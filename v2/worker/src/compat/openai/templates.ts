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

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpServerResponse } from "effect/http";
import type { Context, Hono } from "hono";
import { domainFailure, legacy } from "../../api/support.ts";
import { randomId } from "../../crypto.ts";
import { isDomainError, toApiError } from "../../effect/errors.ts";
import { hostMatches } from "../../lib/network-policy.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError, unsupported } from "./errors.ts";
import { loadFileEffect } from "./files.ts";
import { normalizeEnvironmentNetwork, normalizeHostedEnvironment, nowSec, parseEnvironmentFiles, type Json } from "./mapping.ts";
import type { Ctx, OpenAIRequest, OpenAIRoute } from "./routes.ts";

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

const decodeTemplate = Schema.decodeUnknownEffect(Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    name: Schema.NullOr(Schema.String),
    created_at: Schema.Finite,
    updated_at: Schema.Finite,
    config: Schema.Record(Schema.String, Schema.Unknown),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
));

function templateFailure(cause: unknown) {
  return cause instanceof OpenAICompatError ? cause : domainFailure(cause);
}

function templateSync<A>(run: () => A) {
  return Effect.try({ try: run, catch: templateFailure });
}

function runTemplateEffect<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError((error) => {
    if (!isDomainError(error)) return error;
    return error._tag === "InternalDefectError" && error.code === "internal_error" && error.legacyStatus === undefined
      ? error.cause
      : toApiError(error);
  })));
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

const loadTemplate = Effect.fn("OpenAITemplate.load")(function*(ctx: Ctx, id: string, param: string | null = null) {
  if (!ID_RE.test(id)) return yield* Effect.fail(templateNotFound(id, param));
  const doc = yield* legacy(() => ctx.tenant.compatGet(NS_TEMPLATE, id));
  if (!doc) return yield* Effect.fail(templateNotFound(id, param));
  return yield* decodeTemplate(doc).pipe(Effect.mapError(domainFailure));
});

const putTemplate = Effect.fn("OpenAITemplate.put")((ctx: Ctx, doc: TemplateDoc) =>
  legacy(() => ctx.tenant.compatPut(NS_TEMPLATE, doc.id, doc, null, { createdAt: doc.created_at })),
);

/** Validates a template configuration (as an `openai_hosted` environment would be) and its `file_id` files. */
const checkConfig = Effect.fn("OpenAITemplate.checkConfig")(function*(ctx: Ctx, config: Json) {
  yield* Effect.try({
    try: () => normalizeHostedEnvironment({ type: "openai_hosted", ...config }, "envtpl_check", "environment", { allowFiles: true }),
    catch: (err) => templateFailure(asTemplateError(err)),
  });
  const files = Array.isArray(config.files) ? (config.files as Json[]) : [];
  if (files.length > MAX_TEMPLATE_FILES) return yield* Effect.fail(invalid(`\`files\` holds at most ${MAX_TEMPLATE_FILES} files.`, "files"));
  const parsed = yield* templateSync(() => parseEnvironmentFiles(files, "files"));
  let inline = 0;
  for (const [i, f] of parsed.files.entries()) {
    if (f.type === "inline") {
      inline += Number(f.size_bytes) || 0;
      if (inline > MAX_TEMPLATE_INLINE_BYTES) {
        return yield* Effect.fail(invalid(
          `A template's inline files hold at most ${MAX_TEMPLATE_INLINE_BYTES} bytes in total on camelRun: upload larger files to POST /files and reference them with { type: "file_id" }.`,
          `files[${i}].data`,
        ));
      }
      continue;
    }
    yield* loadFileEffect(ctx.tenant, String(f.file_id)).pipe(Effect.mapError((err) =>
      err instanceof OpenAICompatError && err.status === 404
        ? new OpenAICompatError(404, "invalid_request_error", err.message, "not_found", `files[${i}].file_id`)
        : templateFailure(err),
    ));
  }
});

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
export function expandEnvironmentTemplate(ctx: Ctx, raw: unknown, param: string): Promise<unknown> {
  return runTemplateEffect(expandEnvironmentTemplateEffect(ctx, raw, param));
}

export const expandEnvironmentTemplateEffect = Effect.fn("OpenAITemplate.expand")(function*(ctx: Ctx, raw: unknown, param: string) {
  if (!isObj(raw) || raw.type !== "openai_hosted" || raw.environment_template_id === undefined || raw.environment_template_id === null) return raw;
  const id = raw.environment_template_id;
  if (typeof id !== "string") return yield* Effect.fail(invalid("`environment_template_id` must be a string.", `${param}.environment_template_id`));
  if (raw.environment_id !== undefined && raw.environment_id !== null) {
    return yield* Effect.fail(invalid("Provide either `environment_id` or `environment_template_id`, not both.", `${param}.environment_template_id`));
  }
  const doc = yield* loadTemplate(ctx, id, `${param}.environment_template_id`);
  const merged: Json = { ...doc.config, type: "openai_hosted" };
  for (const [k, v] of Object.entries(raw)) {
    if (k === "type" || k === "environment_template_id" || v === undefined || v === null) continue;
    merged[k] = v;
  }
  if (raw.network !== undefined && raw.network !== null) {
    const within = yield* templateSync(() => networkWithin(
      normalizeEnvironmentNetwork(raw.network, `${param}.network`),
      normalizeEnvironmentNetwork(doc.config.network, `${param}.network`),
    ));
    if (!within) {
      return yield* Effect.fail(invalid(`\`network\` cannot broaden the network policy of environment template '${id}'.`, `${param}.network`));
    }
  }
  return merged;
});

type ListQuery = { after: string | null; limit: number; order: "asc" | "desc" };
type ListOf = (data: Json[], hasMore: boolean) => Json;
type TemplateRoute<RequestContext> = (
  method: "GET" | "POST" | "DELETE" | "*",
  path: `/${string}`,
  handle: (ctx: Ctx, c: RequestContext) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown>,
) => void;

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status, contentType: "application/json" });

function registerRoutes<RequestContext>(
  route: TemplateRoute<RequestContext>,
  readBody: (c: RequestContext) => Effect.Effect<Json, unknown>,
  idOf: (c: RequestContext) => string,
  listQuery: (c: RequestContext) => ListQuery,
  listOf: ListOf,
): void {
  route("POST", "/agents/environments/templates", Effect.fn("OpenAITemplate.create")(function*(ctx: Ctx, c: RequestContext) {
    const body = yield* readBody(c);
    const { config, name } = yield* templateSync(() => ({ config: applyFields({}, body), name: templateName(body.name) }));
    yield* checkConfig(ctx, config);
    const now = yield* Clock.currentTimeMillis;
    const doc: TemplateDoc = { id: randomId("envtpl", 16), name, created_at: now, updated_at: now, config };
    yield* putTemplate(ctx, doc);
    return json(renderTemplate(doc), 201);
  }));
  route("GET", "/agents/environments/templates", Effect.fn("OpenAITemplate.list")(function*(ctx: Ctx, c: RequestContext) {
    const q = listQuery(c);
    const page = yield* legacy(() => ctx.tenant.compatList(NS_TEMPLATE, { parent: null, afterId: q.after, limit: q.limit, order: q.order }));
    const docs = yield* Effect.forEach(page.docs, (doc) => decodeTemplate(doc).pipe(Effect.mapError(domainFailure)));
    return json(listOf(docs.map(renderTemplate), page.next !== null));
  }));
  route("GET", "/agents/environments/templates/:id", Effect.fn("OpenAITemplate.retrieve")(function*(ctx: Ctx, c: RequestContext) {
    return json(renderTemplate(yield* loadTemplate(ctx, idOf(c))));
  }));
  route("POST", "/agents/environments/templates/:id", Effect.fn("OpenAITemplate.update")(function*(ctx: Ctx, c: RequestContext) {
    const doc = yield* loadTemplate(ctx, idOf(c));
    const body = yield* readBody(c);
    const { config, name } = yield* templateSync(() => ({
      config: applyFields(doc.config, body),
      name: "name" in body ? templateName(body.name) : doc.name,
    }));
    yield* checkConfig(ctx, config);
    const now = yield* Clock.currentTimeMillis;
    const next: TemplateDoc = { ...doc, name, config, updated_at: Math.max(now, doc.updated_at + 1) };
    yield* putTemplate(ctx, next);
    return json(renderTemplate(next));
  }));
  route("DELETE", "/agents/environments/templates/:id", Effect.fn("OpenAITemplate.delete")(function*(ctx: Ctx, c: RequestContext) {
    const doc = yield* loadTemplate(ctx, idOf(c));
    yield* legacy(() => ctx.tenant.compatDelete(NS_TEMPLATE, doc.id));
    return json({ id: doc.id, deleted: true, object: "agent.environment.template.deleted" });
  }));
  route("*", "/agents/environments/templates/*", () => Effect.fail(unsupported("This environment template route")));
}

export function registerTemplateEffectRoutes(
  route: OpenAIRoute,
  readBody: (c: OpenAIRequest) => Effect.Effect<Json, unknown>,
  listQuery: (c: OpenAIRequest) => ListQuery,
  listOf: ListOf,
): void {
  registerRoutes<OpenAIRequest>(route, readBody, (c) => c.params.id ?? "", listQuery, listOf);
}

export function registerTemplateRoutes(
  app: Hono<{ Bindings: Env }>,
  h: (fn: (ctx: Ctx, c: C) => Promise<Response>) => (c: C) => Promise<Response>,
  readBody: (c: C) => Promise<Json>,
  listQuery: (c: C) => ListQuery,
  listOf: ListOf,
): void {
  registerRoutes<C>((method, path, handle) => {
    const handler = h((ctx, c) => runTemplateEffect(handle(ctx, c)).then((res) => HttpServerResponse.toWeb(res)));
    if (method === "*") app.all(path, handler);
    else app.on(method, path, handler);
  }, (c) => Effect.tryPromise({ try: () => readBody(c), catch: templateFailure }), (c) => c.req.param("id") ?? "", listQuery, listOf);
}
