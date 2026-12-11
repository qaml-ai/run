/**
 * OpenAI environment templates (`/agents/environments/templates`, `client.beta.agents.environments.templates`) and
 * `environment_template_id`.
 *
 * A template is reusable `openai_hosted` configuration: `name`, `network`, `packages`, `files`, `env` and
 * `setup_commands`. It is a facade document (`oai.environment_template`) in the tenant's TenantDO. Reads never show
 * the confidential parts: `env`, setup command bodies and inline file contents (an inline file shows `path`,
 * `size_bytes` and `type`). A session (or `POST /agents/environments`) that names it with `environment_template_id`
 * starts from the template's configuration as it is then; each field the request gives (not omitted, not null)
 * replaces the template's, and a request's `network` may not be broader than the template's. `file_id` files are
 * resolved for each session. Skills, plugins, capability directories and the desktop are refused as everywhere else.
 */

import type { Context, Hono } from "hono";
import { randomId } from "../../crypto.ts";
import { hostMatches } from "../../lib/network-policy.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError, unsupported } from "./errors.ts";
import { fileNotFound, loadFiles } from "./files.ts";
import { normalizeEnvironmentNetwork, normalizeHostedEnvironment, nowSec, parseEnvironmentFiles, type Json } from "./mapping.ts";
import type { Ctx } from "./routes.ts";

type C = Context<{ Bindings: Env }>;

export const NS_TEMPLATE = "oai.environment_template";
const ID_RE = /^envtpl_[A-Za-z0-9]{1,64}$/;
/** The fields of a template (create and update). Any other is OpenAI's `unknown_parameter`. */
const TEMPLATE_FIELDS = ["capability_directories", "desktop", "env", "files", "name", "network", "packages", "plugins", "setup_commands", "skills"] as const;
/** At most this many files in a template, as at OpenAI. */
const MAX_TEMPLATE_FILES = 50;
/**
 * Inline file contents a template keeps, decoded, in total. A template is one TenantDO document (512 KiB at most), so
 * larger files go in as Files API files (`file_id`), which a template references instead of holding.
 */
export const MAX_TEMPLATE_INLINE_BYTES = 256 * 1024;

interface TemplateDoc extends Json {
  id: string;
  name: string | null;
  created_at: number;
  updated_at: number;
  /** The configuration as given (validated): `network`, `packages`, `files` (with inline data), `env`, `setup_commands`. */
  config: Json;
}

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Moves an error's `param` from `environment.x` (as `normalizeHostedEnvironment` names it) to the template's `x`. */
function asTemplateError(err: unknown): unknown {
  if (err instanceof OpenAICompatError && err.param?.startsWith("environment.")) {
    const out = new OpenAICompatError(err.status, err.type, err.message, err.code, err.param.slice("environment.".length));
    out.nullCode = err.nullCode;
    return out;
  }
  return err;
}

function templateNotFound(id: string, param: string | null = null): OpenAICompatError {
  return new OpenAICompatError(404, "not_found_error", `No environment template found with id '${id}'.`, "not_found", param);
}

/** Validates a template configuration (as an `openai_hosted` environment would be) and its `file_id` files. */
async function checkConfig(ctx: Ctx, config: Json): Promise<void> {
  try {
    normalizeHostedEnvironment({ type: "openai_hosted", ...config }, "envtpl_check", "environment", { allowFiles: true });
  } catch (err) {
    throw asTemplateError(err);
  }
  const files = Array.isArray(config.files) ? (config.files as Json[]) : [];
  if (files.length > MAX_TEMPLATE_FILES) throw invalid(`\`files\` holds at most ${MAX_TEMPLATE_FILES} files.`, "files");
  const parsed = parseEnvironmentFiles(files, "files");
  const fileIds = parsed.files.filter((f) => f.type !== "inline").map((f) => String(f.file_id));
  const filesById = fileIds.length > 0 ? await loadFiles(ctx.tenant, fileIds) : new Map();
  let inline = 0;
  for (const [i, f] of parsed.files.entries()) {
    if (f.type === "inline") {
      inline += Number(f.size_bytes) || 0;
      if (inline > MAX_TEMPLATE_INLINE_BYTES) {
        throw invalid(
          `A template's inline files hold at most ${MAX_TEMPLATE_INLINE_BYTES} bytes in total on camelRun: upload larger files to POST /files and reference them with { type: "file_id" }.`,
          `files[${i}].data`,
        );
      }
      continue;
    }
    const id = String(f.file_id);
    if (!filesById.has(id)) {
      throw new OpenAICompatError(404, "invalid_request_error", fileNotFound(id).message, "not_found", `files[${i}].file_id`);
    }
  }
}

function templateName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 256) throw invalid("`name` must be a string of 1 to 256 characters.", "name");
  return raw;
}

/** A create (`base` null) or an update onto `base`: each given field replaces; `null` resets it (`name` clears). */
function applyFields(base: Json, body: Json): Json {
  for (const k of Object.keys(body)) {
    if (!(TEMPLATE_FIELDS as readonly string[]).includes(k)) {
      throw new OpenAICompatError(400, "invalid_request_error", `Unknown parameter: '${k}'.`, "unknown_parameter", k);
    }
  }
  const out: Json = { ...base };
  for (const k of TEMPLATE_FIELDS) {
    if (k === "name" || !(k in body)) continue;
    if (body[k] === null) delete out[k];
    else out[k] = body[k];
  }
  return out;
}

/** The template as OpenAI shows it: no env values, setup commands or inline contents. */
export function renderTemplate(doc: TemplateDoc): Json {
  const config = doc.config;
  const network = normalizeEnvironmentNetwork(config.network, "network");
  const pk = isObj(config.packages) ? config.packages : {};
  const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
  const files = parseEnvironmentFiles(config.files, "files").files.map((f) =>
    f.type === "file_id" ? { file_id: f.file_id, path: f.path, type: "file_id" } : { path: f.path, size_bytes: f.size_bytes, type: "inline" },
  );
  return {
    id: doc.id,
    object: "agent.environment.template",
    capability_directories: [],
    created_at: nowSec(doc.created_at),
    desktop: { enabled: false },
    files,
    name: doc.name,
    network: { access: network.access, allowed_domains: network.allowed_domains, ...(network.blocked_domains?.length ? { blocked_domains: network.blocked_domains } : {}) },
    packages: { npm: list(pk.npm), python: list(pk.python), system: list(pk.system) },
    plugins: [],
    skills: [],
    updated_at: nowSec(doc.updated_at),
  };
}

/**
 * True when `asked` reaches no host `base` does not: disabled ⊂ an allowlist ⊂ enabled, an allowlist within the base's
 * allowlist, and under a base denylist, a denylist holding all of its hosts or an allowlist reaching none of them.
 */
function networkWithin(asked: ReturnType<typeof normalizeEnvironmentNetwork>, base: ReturnType<typeof normalizeEnvironmentNetwork>): boolean {
  if (base.access === "enabled" || asked.access === "disabled") return true;
  if (base.access === "disabled") return false;
  if (asked.access === "enabled") return false;
  const baseBlocked = base.blocked_domains ?? [];
  const askedBlocked = asked.blocked_domains ?? [];
  if (baseBlocked.length > 0) {
    if (askedBlocked.length > 0) return baseBlocked.every((d) => askedBlocked.includes(d));
    return !baseBlocked.some((d) => hostMatches(d, asked.allowed_domains));
  }
  // The base is an allowlist: a denylist reaches nearly everything.
  if (askedBlocked.length > 0) return false;
  return asked.allowed_domains.every((h) => hostMatches(h, base.allowed_domains) || base.allowed_domains.includes(h));
}

/**
 * An `openai_hosted` environment of a request with `environment_template_id`, as the template expands it: the
 * template's configuration with each field the request gives (not omitted, not null) in its place. A `network`
 * broader than the template's is a 400. Without `environment_template_id`, `raw` itself.
 */
export async function expandEnvironmentTemplate(ctx: Ctx, raw: unknown, param: string): Promise<unknown> {
  if (!isObj(raw) || raw.type !== "openai_hosted" || raw.environment_template_id === undefined || raw.environment_template_id === null) return raw;
  const id = raw.environment_template_id;
  if (typeof id !== "string") throw invalid("`environment_template_id` must be a string.", `${param}.environment_template_id`);
  if (raw.environment_id !== undefined && raw.environment_id !== null) {
    throw invalid("Provide either `environment_id` or `environment_template_id`, not both.", `${param}.environment_template_id`);
  }
  const doc = ID_RE.test(id) ? ((await ctx.tenant.compatGet(NS_TEMPLATE, id)) as TemplateDoc | null) : null;
  if (!doc) throw templateNotFound(id, `${param}.environment_template_id`);
  const merged: Json = { ...doc.config, type: "openai_hosted" };
  for (const [k, v] of Object.entries(raw)) {
    if (k === "type" || k === "environment_template_id" || v === undefined || v === null) continue;
    merged[k] = v;
  }
  if (raw.network !== undefined && raw.network !== null) {
    const asked = normalizeEnvironmentNetwork(raw.network, `${param}.network`);
    const base = normalizeEnvironmentNetwork(doc.config.network, `${param}.network`);
    if (!networkWithin(asked, base)) {
      throw invalid(`\`network\` cannot broaden the network policy of environment template '${id}'.`, `${param}.network`);
    }
  }
  return merged;
}

export function registerTemplateRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C) => Promise<Json>,
  listQuery: (c: C) => { after: string | null; limit: number; order: "asc" | "desc" },
  listOf: (data: Json[], hasMore: boolean) => Json,
): void {
  const load = async (ctx: Ctx, id: string): Promise<TemplateDoc> => {
    const doc = ID_RE.test(id) ? ((await ctx.tenant.compatGet(NS_TEMPLATE, id)) as TemplateDoc | null) : null;
    if (!doc) throw templateNotFound(id);
    return doc;
  };
  const put = (ctx: Ctx, doc: TemplateDoc) => ctx.tenant.compatPut(NS_TEMPLATE, doc.id, doc, null, { createdAt: doc.created_at });

  app.post("/agents/environments/templates", h(async (ctx, c) => {
    const body = await readBody(c);
    const config = applyFields({}, body);
    const name = templateName(body.name);
    await checkConfig(ctx, config);
    const now = Date.now();
    const doc: TemplateDoc = { id: randomId("envtpl", 16), name, created_at: now, updated_at: now, config };
    await put(ctx, doc);
    return Response.json(renderTemplate(doc), { status: 201 });
  }));
  app.get("/agents/environments/templates", h(async (ctx, c) => {
    const q = listQuery(c);
    const page = await ctx.tenant.compatList(NS_TEMPLATE, { parent: null, afterId: q.after, limit: q.limit, order: q.order });
    return Response.json(listOf(page.docs.map((d) => renderTemplate(d as TemplateDoc)), page.next !== null));
  }));
  app.get("/agents/environments/templates/:id", h(async (ctx, c) => {
    return Response.json(renderTemplate(await load(ctx, c.req.param("id") ?? "")));
  }));
  app.post("/agents/environments/templates/:id", h(async (ctx, c) => {
    const doc = await load(ctx, c.req.param("id") ?? "");
    const body = await readBody(c);
    const config = applyFields(doc.config, body);
    const name = "name" in body ? templateName(body.name) : doc.name;
    await checkConfig(ctx, config);
    const next: TemplateDoc = { ...doc, name, config, updated_at: Math.max(Date.now(), doc.updated_at + 1) };
    await put(ctx, next);
    return Response.json(renderTemplate(next));
  }));
  app.delete("/agents/environments/templates/:id", h(async (ctx, c) => {
    const doc = await load(ctx, c.req.param("id") ?? "");
    await ctx.tenant.compatDelete(NS_TEMPLATE, doc.id);
    return Response.json({ id: doc.id, deleted: true, object: "agent.environment.template.deleted" });
  }));
  app.all("/agents/environments/templates/*", h(async () => {
    throw unsupported("This environment template route");
  }));
}
