/**
 * Managed Agents → camelRun identity: the organization and workspace a camelRun account is, and the routes that name
 * them (`GET /v1/models`, `GET /v1/organizations/me`).
 *
 * Anthropic's API names the credential's organization and workspace in two headers on every authenticated response,
 * `anthropic-organization-id` (a UUID) and `anthropic-workspace-id` (`wrkspc_…`). Anthropic's Terraform provider
 * (`anthropics/anthropic`) reads them from `GET /v1/models?limit=1` before every plan and apply, and stops unless the
 * organization is the provider block's `organization_id` (and the workspace its `workspace_id`, when set).
 *
 * A camelRun account is one organization with one workspace. Both ids are derived from the tenant id, so they are
 * stable for the account's life and never stored:
 *
 * - organization: the UUIDv5 of the tenant id in `ORGANIZATION_NAMESPACE`;
 * - workspace: `wrkspc_` + the tenant id (`wrkspc_tnt_81cf13ab960b84a7`).
 *
 * `GET /v2/me` returns both (`anthropicOrganizationId`, `anthropicWorkspaceId`), and every facade response that
 * follows a verified key carries the two headers.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { modelRetirement } from "../../model-catalog-data.ts";
import { invalid, notFound } from "./errors.ts";

/** The UUIDv5 namespace of camelRun organization ids (a fixed random UUID; changing it changes every id). */
const ORGANIZATION_NAMESPACE = "6f1d0c52-8a3e-4b7c-9d2e-5a4f3c1b0e97";

export const ORGANIZATION_HEADER = "anthropic-organization-id";
export const WORKSPACE_HEADER = "anthropic-workspace-id";

const orgIds = new Map<string, string>();

/** RFC 9562 UUIDv5 (SHA-1, name-based) of `name` in `namespace`. */
async function uuidV5(namespace: string, name: string): Promise<string> {
  const ns = namespace.replace(/-/g, "");
  const bytes = new Uint8Array(16 + new TextEncoder().encode(name).length);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(ns.slice(i * 2, i * 2 + 2), 16);
  bytes.set(new TextEncoder().encode(name), 16);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The Anthropic organization id (a lowercase UUID) of a camelRun tenant. */
export async function organizationIdFor(tenantId: string): Promise<string> {
  let id = orgIds.get(tenantId);
  if (!id) {
    id = await uuidV5(ORGANIZATION_NAMESPACE, tenantId);
    orgIds.set(tenantId, id);
  }
  return id;
}

/** The Anthropic workspace id (`wrkspc_…`) of a camelRun tenant. */
export function workspaceIdFor(tenantId: string): string {
  return `wrkspc_${tenantId.replace(/[^0-9A-Za-z_]/g, "_")}`;
}

/** Both ids, as `GET /v2/me` returns them. */
export async function anthropicIdentity(tenantId: string): Promise<{ anthropicOrganizationId: string; anthropicWorkspaceId: string }> {
  return { anthropicOrganizationId: await organizationIdFor(tenantId), anthropicWorkspaceId: workspaceIdFor(tenantId) };
}

// ---- Models ----

type ModelInfo = { type: "model"; id: string; display_name: string; max_input_tokens: number; max_tokens: number };

/**
 * The Claude models a Managed Agents agent can name by their bare id (`model: "claude-opus-5-5"`), from the catalog
 * camelRun prices: pi-ai's Anthropic catalog, without the ones Anthropic retired. Only what camelRun knows is returned:
 * `id`, `display_name`, `max_input_tokens` and `max_tokens`. Anthropic's `created_at`, `capabilities` and lifecycle
 * fields are left out rather than made up. Catalog order (pi-ai's), not Anthropic's newest-first.
 */
function catalogModels(): ModelInfo[] {
  return (Object.values(ANTHROPIC_MODELS) as Model<Api>[])
    .filter((m) => !modelRetirement(`anthropic/${m.id}`))
    .map((m) => ({ type: "model", id: m.id, display_name: m.name, max_input_tokens: m.contextWindow, max_tokens: m.maxTokens }));
}

/** `GET /v1/models`: Anthropic's page shape (`data`, `has_more`, `first_id`, `last_id`), with `after_id`/`before_id`. */
export function listModels(query: { limit?: string; after_id?: string; before_id?: string }): Json {
  const raw = query.limit;
  const limit = raw === undefined || raw === "" ? 20 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw invalid("limit must be an integer from 1 to 1000");
  if (query.after_id && query.before_id) throw invalid("Send after_id or before_id, not both");
  const all = catalogModels();
  let start = 0;
  let end = all.length;
  if (query.after_id) {
    const at = all.findIndex((m) => m.id === query.after_id);
    if (at < 0) throw invalid(`after_id: unknown model '${query.after_id.slice(0, 128)}'`);
    start = at + 1;
  }
  if (query.before_id) {
    const at = all.findIndex((m) => m.id === query.before_id);
    if (at < 0) throw invalid(`before_id: unknown model '${query.before_id.slice(0, 128)}'`);
    end = at;
    start = Math.max(0, end - limit);
  }
  const data = all.slice(start, Math.min(end, start + limit));
  const hasMore = query.before_id ? start > 0 : start + data.length < end;
  return { data, has_more: hasMore, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null };
}

/** `GET /v1/models/:id`. */
export function getModel(id: string): Json {
  const found = catalogModels().find((m) => m.id === id);
  if (!found) throw notFound("Model", id);
  return found;
}

type Json = Record<string, unknown>;
