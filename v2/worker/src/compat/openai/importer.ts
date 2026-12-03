/**
 * `POST /openai/v1/_camelrun/import`: copies a customer's OpenAI Agents API data into camelRun, so sessions continue
 * with their history and the same ids.
 *
 *   files        → Files API files (user_data, vision, assistants) with their original ids, so `file_id`s keep working
 *                  (at most 20 MiB each and 256 MiB per import)
 *   agents       → facade agents with their original ids (an id that already exists here is skipped)
 *   sessions     → camelRun keyed agents + facade sessions; items become history through `import-history`
 *   artifacts    → files in the session agent's repository (at most 5 MiB each, 50 MiB per import)
 *   automations  → `existing_session` ones that target an imported session (camelRun schedules), and `new_session`
 *                  ones (facade timers); see `newSessionTargetFor` for what OpenAI does not export
 *   vaults       → reported only: secrets cannot be exported, so each credential needs re-entry
 *   assistants   → not importable: the Assistants API was shut down on 2026-08-26
 *
 * Key hygiene: the customer's OpenAI key lives in this request only. It is sent to https://api.openai.com and
 * nowhere else (no redirects followed; `openaiApiBase` has the local test override), it is never stored, logged or
 * returned, and errors from OpenAI are reported by HTTP status only (OpenAI's error text can echo a masked key).
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { randomId } from "../../crypto.ts";
import { EgressHttpClient } from "../../effect/egress.ts";
import { vmSizesSupported } from "../../lib/vm-size.ts";
import { invalid, OpenAICompatError } from "./errors.ts";
import { normalizeEnvironmentNetwork, type Json } from "./mapping.ts";
import { createAgentDoc, createSessionDoc, v2, type Ctx } from "./routes.ts";
import { MAX_FILE_BYTES, putFile, USABLE_PURPOSES } from "./files.ts";
import { domainEntryProblem } from "../../lib/web-tool-policy.ts";

const OPENAI_API = "https://api.openai.com/v1";
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
const MAX_ARTIFACT_TOTAL = 50 * 1024 * 1024;
const MAX_FILES_TOTAL = 256 * 1024 * 1024;
const IMPORT_CHUNK = 400;
const SUPPORTED_TOOL_TYPES = new Set(["function", "mcp", "web_search", "tool_search", "programmatic_tool_calling"]);

class UpstreamError extends Error {
  readonly status: number;
  readonly what: string;

  constructor(status: number, what: string) {
    super(`OpenAI answered HTTP ${status} for ${what}`);
    this.status = status;
    this.what = what;
  }
}

interface Upstream {
  get(path: string, opts?: { binary?: boolean; max?: number }): Promise<unknown>;
}

/**
 * https://api.openai.com/v1, always in production. A local test runtime (neither `CAMELFS_BACKEND=cloudflare` nor
 * `STRIPE_MODE=live`, the rule `assertSafeWebhookUrl` uses for loopback) may point the importer at a fake API on
 * `http://127.0.0.1:<port>` with `OPENAI_IMPORT_BASE_URL`; nothing else is accepted.
 */
export function openaiApiBase(env: { CAMELFS_BACKEND?: string; STRIPE_MODE?: string; OPENAI_IMPORT_BASE_URL?: string }): string {
  const override = env.OPENAI_IMPORT_BASE_URL;
  const local = env.CAMELFS_BACKEND !== "cloudflare" && env.STRIPE_MODE !== "live";
  if (local && typeof override === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/.test(override)) return override;
  return OPENAI_API;
}

const decodeUpstreamJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const readOpenAIImportResponse = Effect.fn("OpenAIImport.get")(function*(
  base: string, key: Redacted.Redacted<string>, headers: Record<string, string>, path: string,
  opts?: { binary?: boolean; max?: number },
) {
  const client = yield* EgressHttpClient;
  const transport = yield* FetchHttpClient.Fetch;
  const maxResponseBytes = opts?.max ?? (opts?.binary ? MAX_ARTIFACT_BYTES : MAX_RESPONSE_BYTES);
  let receivedHeaders = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await transport(input, { ...init, redirect: "manual" });
    receivedHeaders = true;
    if (!response.body) return response;
    if (!response.ok) {
      await response.body.cancel().catch(() => {});
      return new Response(null, { status: response.status });
    }
    // Import limits count the returned bytes, including when fetch decodes a compressed response.
    if (Number(response.headers.get("content-length")) > maxResponseBytes) {
      const body = new Response(response.body, response);
      body.headers.delete("content-length");
      return body;
    }
    return response;
  };
  const request = HttpClientRequest.get(`${base}${path}`, { headers: {
    authorization: `Bearer ${Redacted.value(key)}`,
    "OpenAI-Beta": "agents=v1",
    accept: opts?.binary ? "application/octet-stream" : "application/json",
    ...headers,
  } });
  const failure = (status: number) => new UpstreamError(status, describe(path));
  const { response, bytes } = yield* client.fetchWithPolicy(request, {
    attemptTimeoutMs: 30_000,
    totalTimeoutMs: 30_000,
    maxResponseBytes,
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.withTracerEnabled(false),
    Effect.mapError((err) => err._tag === "PayloadTooLargeError" ? failure(413) : receivedHeaders ? err : failure(0)),
  );
  if (response.status < 200 || response.status >= 300) return yield* Effect.fail(failure(response.status));
  if (opts?.binary) return bytes;
  return yield* decodeUpstreamJson(new TextDecoder().decode(bytes)).pipe(Effect.mapError(() => failure(502)));
});

/** A path without its query, for reports (no ids of the customer's are hidden; the key never appears in a path). */
function describe(path: string): string {
  return `GET /v1${path.split("?")[0]}`;
}

async function listAll(api: Upstream, path: string, query = ""): Promise<Json[]> {
  const out: Json[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const q = `${sep}limit=${PAGE_LIMIT}${query}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    const body = (await api.get(`${path}${q}`)) as { data?: Json[]; has_more?: boolean; last_id?: string | null };
    const data = Array.isArray(body?.data) ? body.data : [];
    out.push(...data);
    const last = (body?.last_id as string | undefined) ?? (data[data.length - 1]?.id as string | undefined) ?? null;
    if (!body?.has_more || !last || last === after) break;
    after = last;
  }
  return out;
}

function safeId(raw: unknown): string | null {
  return typeof raw === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(raw) ? raw : null;
}

/** Drops what camelRun cannot take from a config, saying what and why. */
function importableConfig(src: Json, what: string, warnings: string[], reentry: Json[]): Json {
  const tools: Json[] = [];
  for (const t of (Array.isArray(src.tools) ? src.tools : []) as Json[]) {
    const type = String(t?.type ?? "");
    if (!SUPPORTED_TOOL_TYPES.has(type)) {
      warnings.push(`${what}: dropped the ${type} tool (not supported by camelRun)`);
      continue;
    }
    if (type === "web_search" && Array.isArray(t.allowed_domains) && t.allowed_domains.some((d) => typeof d !== "string" || domainEntryProblem(String(d).trim().replace(/^https?:\/\//i, ""), false))) {
      // A list camelRun cannot read as domains is not applied loosely: the tool is left out.
      warnings.push(`${what}: dropped the web_search tool (its allowed_domains has an entry that is not a plain domain)`);
      continue;
    }
    if (type === "mcp") {
      const tr = (t.transport ?? {}) as Json;
      if (tr.type !== "http") {
        warnings.push(`${what}: dropped MCP server '${String(t.server_label)}' (stdio transport)`);
        continue;
      }
      const hadCredentials = Boolean(t.credential_id) || Object.keys((tr.headers as Json | undefined) ?? {}).length > 0;
      if (hadCredentials) {
        reentry.push({ object: "mcp_server", owner: what, server_label: t.server_label, server_url: tr.server_url, reason: "MCP credentials are not exported; set transport.authorization or headers again, or store the token in a camelRun vault (POST /vaults/{id}/credentials) and set the session's vault_ids" });
      }
      tools.push({
        type: "mcp",
        server_label: t.server_label,
        transport: { type: "http", server_url: tr.server_url },
        ...(Array.isArray(t.allowed_tools) ? { allowed_tools: t.allowed_tools } : {}),
        ...(t.request_metadata ? { request_metadata: t.request_metadata } : {}),
        ...(t.required !== undefined ? { required: t.required } : {}),
      });
      continue;
    }
    if (type === "function") {
      tools.push({ type, name: t.name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} }, ...(t.defer_loading !== undefined ? { defer_loading: t.defer_loading } : {}) });
      continue;
    }
    tools.push(t);
  }
  const cfg: Json = { model: src.model, tools };
  for (const k of ["instructions", "reasoning", "service_tier", "text", "multi_agent", "compaction", "experimental"]) {
    if (src[k] !== undefined && src[k] !== null) cfg[k] = src[k];
  }
  return cfg;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content as Json[]) {
    if (typeof c?.text === "string") parts.push(c.text);
    else if (c?.type === "input_image") parts.push(`[image: ${typeof c.image_url === "string" && !c.image_url.startsWith("data:") ? c.image_url : "inline image"}]`);
  }
  return parts.join("\n\n");
}

/** OpenAI session items → camelRun history (`import-history` StoredMessages). */
export function itemsToHistory(items: Json[], turnTimes: Map<string, number>, fallbackStartMs: number): Json[] {
  const out: Json[] = [];
  const callNames = new Map<string, string>();
  const answered = new Set<string>();
  let seq = 0;
  let clock = fallbackStartMs;
  const at = (turnId: string | null) => {
    const t = turnId ? turnTimes.get(turnId) : undefined;
    clock = Math.max(clock + 1, t ?? clock + 1);
    return clock;
  };
  const msg = (role: string, content: Json, turnId: string | null, item: Json) => {
    const text = typeof content.text === "string" ? content.text : "";
    out.push({
      seq: ++seq,
      runId: turnId,
      role,
      content: { ...content, meta: { openai: { item_id: item.id ?? null, type: item.type } } },
      tokensEst: Math.max(1, Math.ceil(text.length / 4)),
      createdAt: at(turnId),
    });
  };
  for (const item of items) {
    const turnId = typeof item.turn_id === "string" ? item.turn_id : null;
    switch (item.type) {
      case "message": {
        const text = textOf(item.content);
        if (!text.trim()) break;
        msg(item.role === "assistant" ? "assistant" : "user", { text }, turnId, item);
        break;
      }
      case "function_call": {
        const callId = String(item.call_id ?? item.id);
        const args = typeof item.arguments === "string" ? safeParse(item.arguments) : (item.arguments ?? {});
        callNames.set(callId, String(item.name));
        msg("assistant", { toolCalls: [{ id: callId, name: String(item.name), argumentsJson: JSON.stringify(args), args }] }, turnId, item);
        break;
      }
      case "function_call_output": {
        const callId = String(item.call_id);
        if (!callNames.has(callId) || answered.has(callId)) break;
        answered.add(callId);
        const failed = item.status === "failed" || (item.error !== null && item.error !== undefined);
        const text = failed ? String(item.error ?? "failed") : textOf(item.output);
        msg("tool", { toolCallId: callId, toolName: callNames.get(callId), text, isError: failed }, turnId, item);
        break;
      }
      case "mcp_call":
      case "command_execution": {
        const callId = String(item.id);
        const name = item.type === "mcp_call" ? `${String(item.server_label)}__${String(item.name)}` : "bash";
        const args = item.type === "mcp_call" ? (typeof item.arguments === "string" ? safeParse(item.arguments) : (item.arguments ?? {})) : { command: item.command };
        callNames.set(callId, name);
        msg("assistant", { toolCalls: [{ id: callId, name, argumentsJson: JSON.stringify(args), args }] }, turnId, item);
        const failed = item.status === "failed" || (item.type === "mcp_call" && item.error !== null && item.error !== undefined);
        const output = item.type === "mcp_call" ? (failed ? item.error : item.output) : item.output;
        msg("tool", { toolCallId: callId, toolName: name, text: typeof output === "string" ? output : JSON.stringify(output ?? null), isError: failed }, turnId, item);
        answered.add(callId);
        break;
      }
      default:
        // reasoning, web_search_call, subagent and computer-use items carry nothing the model needs to continue.
        break;
    }
  }
  // A call with no result (pending when exported) gets one, so the history is valid for every provider.
  for (const [callId, name] of callNames) {
    if (answered.has(callId)) continue;
    const idx = out.findIndex((m) => ((m.content as Json).toolCalls as Json[] | undefined)?.some((c) => c.id === callId));
    const call = out[idx]!;
    out.splice(idx + 1, 0, {
      seq: 0,
      runId: call.runId,
      role: "tool",
      content: { toolCallId: callId, toolName: name, text: "The call had no result when the session was imported.", isError: true, meta: { openai: { synthetic: true } } },
      tokensEst: 10,
      createdAt: call.createdAt,
    });
  }
  out.forEach((m, i) => (m.seq = i + 1));
  return out;
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { _raw: s };
  }
}

function environmentFor(env: Json | undefined, what: string, warnings: string[], sizes: boolean): Json {
  if (!env || env.type === "none") return { type: "none" };
  if (env.type === "openai_hosted") {
    // The container size carries over where this deployment applies sizes; elsewhere the session runs at the
    // deployment's instance type, and says so.
    const size = env.container_size === "small" || env.container_size === "medium" || env.container_size === "large" ? env.container_size : null;
    const sized = size && sizes ? { container_size: size } : {};
    if (size && !sizes) warnings.push(`${what}: container_size '${size}' dropped (this deployment does not size VMs); the session runs at its default instance type`);
    if ((Array.isArray(env.files) && env.files.length) || (Array.isArray(env.skills) && env.skills.length) || (Array.isArray(env.plugins) && env.plugins.length)) {
      warnings.push(`${what}: environment files, skills and plugins were not copied`);
    }
    // The network policy carries over and is enforced. One camelRun cannot express is imported narrower, never wider.
    try {
      const network = normalizeEnvironmentNetwork(env.network, "environment.network");
      if (network.access !== "enabled") {
        warnings.push(
          `${what}: network access '${network.access}'${network.access === "restricted" ? (network.blocked_domains?.length ? ` except ${network.blocked_domains.length} blocked domain(s)` : ` to ${network.allowed_domains.length} domain(s)`) : ""} is enforced for the imported session`,
        );
      }
      return { type: "openai_hosted", network, ...sized };
    } catch {
      warnings.push(`${what}: network policy cannot be expressed in camelRun (an invalid domain); the imported session has no network access`);
      return { type: "openai_hosted", network: { access: "disabled" }, ...sized };
    }
  }
  warnings.push(`${what}: ${String(env.type)} environment imported as 'none'`);
  return { type: "none" };
}

/**
 * A `new_session` automation target as OpenAI returns it (`AutomationTarget`), as a create body. OpenAI does not return
 * confidential values (MCP credentials, setup commands, environment variables, inline file contents), so an automation
 * whose environment needs file contents, a stored environment or a template is skipped, and what may be missing is
 * listed in `warnings` and `needs_reentry`.
 */
function newSessionTargetFor(target: Json, what: string, warnings: string[], reentry: Json[], sizes: boolean): { target: Json } | { skip: string } {
  const env = (target.environment ?? { type: "none" }) as Json;
  let environment: Json;
  if (env.type === "none") {
    environment = { type: "none" };
  } else if (env.type === "openai_hosted") {
    if (typeof env.environment_id === "string") return { skip: "its environment is a stored OpenAI environment (environment_id), which is not imported" };
    if (typeof env.environment_template_id === "string") return { skip: "environment templates are not supported" };
    if (Array.isArray(env.files) && env.files.length > 0) return { skip: "OpenAI does not export inline environment file contents" };
    if ((Array.isArray(env.skills) && env.skills.length) || (Array.isArray(env.plugins) && env.plugins.length)) return { skip: "environment skills and plugins are not supported" };
    environment = environmentFor({ type: "openai_hosted", network: env.network ?? undefined, container_size: env.container_size }, what, warnings, sizes);
    if (env.packages) environment.packages = env.packages;
    warnings.push(`${what}: OpenAI does not export environment setup commands or variables; add them again with an update if it had any`);
  } else {
    return { skip: `${String(env.type)} environments are not supported` };
  }
  if (Array.isArray(target.vault_ids) && target.vault_ids.length > 0) warnings.push(`${what}: vault_ids dropped (vault secrets cannot be exported: recreate the vaults in camelRun and set the target's vault_ids)`);
  const agent = target.agent && typeof target.agent === "object" ? importableConfig(target.agent as Json, what, warnings, reentry) : null;
  if (!agent && typeof target.agent_id !== "string") return { skip: "its target names no agent" };
  return {
    target: {
      type: "new_session",
      ...(agent ? { agent } : { agent_id: target.agent_id }),
      environment,
      input: target.input,
      metadata: target.metadata ?? {},
    },
  };
}

function artifactPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const p = raw.replace(/^\/+/, "").replace(/^workspace\//, "");
  if (!p || p.length > 1024 || p.split("/").some((seg) => seg === ".." || seg === "") || /[\0\r\n]/.test(p)) return null;
  return p;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** The stored type of an imported file, from its name (OpenAI's list does not say; images are checked by their bytes). */
function mimeOf(filename: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(filename)?.[1]?.toLowerCase() ?? "";
  const types: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
    txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", jsonl: "application/jsonl", html: "text/html",
  };
  return types[ext] ?? "application/octet-stream";
}

function upstreamFailure(err: unknown): string {
  if (err instanceof UpstreamError) return err.status === 0 ? `${err.what}: api.openai.com could not be reached` : err.message;
  if (err instanceof OpenAICompatError) return err.message;
  return "unexpected error";
}

export async function importFromOpenAI(ctx: Ctx, body: Json): Promise<Json> {
  return Effect.runPromise(importFromOpenAIEffect(ctx, body).pipe(Effect.provide(EgressHttpClient.layer)));
}

const importFromOpenAIEffect = Effect.fn("OpenAIImport.import")(function*(ctx: Ctx, body: Json) {
  const base = openaiApiBase(ctx.env as unknown as Parameters<typeof openaiApiBase>[0]);
  const context = yield* Effect.context<EgressHttpClient>();
  const run = Effect.runPromiseWith(context);
  const clock = yield* Clock.Clock;
  return yield* Effect.tryPromise({
    try: () => importOpenAIResources(ctx, body, () => clock.currentTimeMillisUnsafe(), (key, headers) => {
      const secret = Redacted.make(key);
      return { get: (path, opts) => run(readOpenAIImportResponse(base, secret, headers, path, opts)) };
    }),
    catch: (err) => err,
  });
});

async function importOpenAIResources(
  ctx: Ctx, body: Json, now: () => number, upstream: (key: string, headers: Record<string, string>) => Upstream,
): Promise<Json> {
  const key = body.openai_api_key;
  if (typeof key !== "string" || key.length < 20 || key.length > 512 || /[\s\0-\x1f\x7f]/.test(key)) {
    throw invalid("`openai_api_key` must be an OpenAI API key.", "openai_api_key");
  }
  const extra: Record<string, string> = {};
  for (const [field, header] of [["organization", "OpenAI-Organization"], ["project", "OpenAI-Project"]] as const) {
    const v = body[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(v)) throw invalid(`\`${field}\` must be an OpenAI ${field} id.`, field);
    extra[header] = v;
  }
  const include = (body.include ?? {}) as Json;
  const want = (k: string) => include[k] !== false;
  const dryRun = body.dry_run === true;
  const maxSessions = body.max_sessions === undefined ? 100 : Number(body.max_sessions);
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 1000) throw invalid("`max_sessions` must be 1..1000.", "max_sessions");
  let sessionIds: string[] | null = null;
  if (body.session_ids !== undefined) {
    if (!Array.isArray(body.session_ids) || body.session_ids.length > 1000 || body.session_ids.some((s) => !safeId(s))) {
      throw invalid("`session_ids` must be an array of session ids.", "session_ids");
    }
    sessionIds = body.session_ids as string[];
  }

  const api = upstream(key, extra);
  const warnings: string[] = [];
  const reentry: Json[] = [];
  const report: Json = {
    object: "camelrun.import",
    id: randomId("import", 8),
    dry_run: dryRun,
    files: { imported: [] as string[], skipped: [] as Json[] },
    agents: { imported: [] as string[], skipped: [] as Json[] },
    sessions: { imported: [] as Json[], skipped: [] as Json[] },
    automations: { imported: [] as string[], skipped: [] as Json[] },
    vaults: [] as Json[],
    needs_reentry: reentry,
    assistants: { importable: false, reason: "The Assistants API was shut down on 2026-08-26; its threads and assistants can no longer be exported." },
    warnings,
  };
  const agents = report.agents as { imported: string[]; skipped: Json[] };
  const sessions = report.sessions as { imported: Json[]; skipped: Json[] };
  const automations = report.automations as { imported: string[]; skipped: Json[] };

  // Probe the key once, so a wrong key is one clear error and not a report full of 401s.
  try {
    await api.get(`/agents?limit=1`);
  } catch (err) {
    if (err instanceof UpstreamError && (err.status === 401 || err.status === 403)) {
      throw new OpenAICompatError(400, "invalid_request_error", `OpenAI rejected the key (HTTP ${err.status}).`, "openai_key_rejected", "openai_api_key");
    }
    throw new OpenAICompatError(502, "server_error", upstreamFailure(err), "openai_unavailable");
  }

  // -- Files (first: sessions and code name them by id) --
  if (want("files")) {
    const files = report.files as { imported: string[]; skipped: Json[] };
    const list = await listAll(api, "/files", "&order=asc").catch((err) => {
      warnings.push(`files: ${upstreamFailure(err)}`);
      return [] as Json[];
    });
    let fileBytes = 0;
    const nowSec = Math.floor(now() / 1000);
    for (const f of list) {
      const id = typeof f.id === "string" && /^file-[A-Za-z0-9_-]{1,128}$/.test(f.id) ? f.id : null;
      const size = typeof f.bytes === "number" ? f.bytes : 0;
      const skip = (reason: string) => files.skipped.push({ id: f.id ?? null, reason });
      if (!id) {
        skip("invalid id");
        continue;
      }
      if (typeof f.purpose !== "string" || !USABLE_PURPOSES.has(f.purpose)) {
        skip(`purpose '${String(f.purpose)}' is not used by agents (camelRun keeps user_data, vision and assistants files)`);
        continue;
      }
      if (typeof f.expires_at === "number" && f.expires_at <= nowSec) {
        skip("expired");
        continue;
      }
      if (size > MAX_FILE_BYTES || fileBytes + size > MAX_FILES_TOTAL) {
        skip(`over the import size limits (${MAX_FILE_BYTES} bytes per file, ${MAX_FILES_TOTAL} per import)`);
        continue;
      }
      if (dryRun) {
        files.imported.push(id);
        continue;
      }
      try {
        const bytes = (await api.get(`/files/${id}/content`, { binary: true, max: MAX_FILE_BYTES })) as Uint8Array;
        fileBytes += bytes.byteLength;
        const created = typeof f.created_at === "number" ? f.created_at : nowSec;
        const filename = typeof f.filename === "string" && f.filename && f.filename.length <= 255 && !/[\\/\u0000-\u001f\u007f]/.test(f.filename) ? f.filename : id;
        const { written } = await putFile(ctx.env, ctx.tenant, ctx.auth.tenantId, {
          bytes,
          filename,
          purpose: f.purpose,
          mimeType: mimeOf(filename),
          expiresInS: typeof f.expires_at === "number" ? f.expires_at - created : null,
          id,
          createdAtSec: created,
        });
        if (written) files.imported.push(id);
        else skip("a file with this id already exists in camelRun");
      } catch (err) {
        skip(upstreamFailure(err));
      }
    }
  }

  // -- Agents --
  if (want("agents")) {
    let list: Json[] = [];
    try {
      list = await listAll(api, "/agents", "&order=asc");
    } catch (err) {
      warnings.push(`agents: ${upstreamFailure(err)}`);
    }
    for (const a of list) {
      const id = safeId(a.id);
      if (!id) {
        agents.skipped.push({ id: a.id ?? null, reason: "invalid id" });
        continue;
      }
      const cfg = importableConfig(a, `agent ${id}`, warnings, reentry);
      if (dryRun) {
        agents.imported.push(id);
        continue;
      }
      try {
        const { written } = await createAgentDoc(
          ctx,
          { ...cfg, name: a.name ?? null, metadata: a.metadata ?? {} },
          { id, createdAtMs: typeof a.created_at === "number" ? a.created_at * 1000 : undefined },
        );
        if (written) agents.imported.push(id);
        else agents.skipped.push({ id, reason: "an agent with this id already exists in camelRun" });
      } catch (err) {
        agents.skipped.push({ id, reason: upstreamFailure(err) });
      }
    }
  }

  // -- Sessions (with history and artifacts) --
  const importedSessions = new Set<string>();
  if (want("sessions")) {
    let list: Json[] = [];
    try {
      if (sessionIds) {
        for (const sid of sessionIds) list.push((await api.get(`/agents/sessions/${encodeURIComponent(sid)}`)) as Json);
      } else {
        list = (await listAll(api, "/agents/sessions", "&order=asc")).slice(0, maxSessions);
      }
    } catch (err) {
      warnings.push(`sessions: ${upstreamFailure(err)}`);
    }
    let artifactBytes = 0;
    for (const s of list) {
      const id = safeId(s.id);
      if (!id) {
        sessions.skipped.push({ id: s.id ?? null, reason: "invalid id" });
        continue;
      }
      const what = `session ${id}`;
      try {
        const [items, turns] = await Promise.all([
          listAll(api, `/agents/sessions/${id}/items`, "&order=asc"),
          listAll(api, `/agents/sessions/${id}/turns`, "&order=asc").catch(() => [] as Json[]),
        ]);
        const turnTimes = new Map<string, number>();
        for (const t of turns) if (typeof t.id === "string" && typeof t.created_at === "number") turnTimes.set(t.id, t.created_at * 1000);
        const createdMs = typeof s.created_at === "number" ? s.created_at * 1000 : now();
        const history = itemsToHistory(items, turnTimes, createdMs);
        if (s.status === "in_progress" || s.status === "requires_action") {
          warnings.push(`${what}: was ${String(s.status)} in OpenAI; it is imported idle with its history so far`);
        }
        const sAgent = (s.agent ?? {}) as Json;
        const cfg = importableConfig(sAgent, what, warnings, reentry);
        if (Array.isArray(s.vault_ids) && s.vault_ids.length > 0) warnings.push(`${what}: vault_ids dropped (vault secrets cannot be exported: recreate the vaults in camelRun and set vault_ids with POST /agents/sessions/{id})`);
        const spend = (s.spend_control ?? null) as Json | null;
        if (dryRun) {
          sessions.imported.push({ id, items: items.length, history_messages: history.length, turns: turns.length });
          importedSessions.add(id);
          continue;
        }
        const doc = await createSessionDoc(
          ctx,
          {
            agent: cfg,
            environment: environmentFor(s.environment as Json | undefined, what, warnings, vmSizesSupported(ctx.env)),
            metadata: s.metadata ?? {},
            ...(spend && typeof spend.limit === "number" ? { spend_control: { limit: spend.limit } } : {}),
          },
          {
            id,
            createdAtMs: createdMs,
            imported: true,
            agentId: safeId(sAgent.id) ?? randomId("agent", 12),
            agentName: typeof sAgent.name === "string" ? sAgent.name : null,
          },
        );
        for (let i = 0; i < history.length; i += IMPORT_CHUNK) {
          await v2(ctx, "POST", `/v2/agents/${doc.camel.agentId}/import-history`, { messages: history.slice(i, i + IMPORT_CHUNK), append: i > 0 });
        }
        let artifacts = 0;
        if (want("artifacts")) {
          const arts = await listAll(api, `/agents/sessions/${id}/artifacts`).catch((err) => {
            warnings.push(`${what}: artifacts: ${upstreamFailure(err)}`);
            return [] as Json[];
          });
          let repoId: string | null = null;
          for (const art of arts) {
            const path = artifactPath(art.path);
            const artId = safeId(art.id);
            if (!path || !artId) {
              warnings.push(`${what}: artifact with an unusable path skipped`);
              continue;
            }
            const size = typeof art.size_bytes === "number" ? art.size_bytes : 0;
            if (size > MAX_ARTIFACT_BYTES || artifactBytes + size > MAX_ARTIFACT_TOTAL) {
              warnings.push(`${what}: artifact ${path} skipped (over the import size limits)`);
              continue;
            }
            try {
              const bytes = (await api.get(`/agents/sessions/${id}/artifacts/${artId}/content`, { binary: true })) as Uint8Array;
              artifactBytes += bytes.byteLength;
              repoId ??= (await v2<{ repoId: string }>(ctx, "PUT", `/v2/agents/${doc.camel.agentId}/repo`)).repoId;
              await v2(ctx, "POST", `/v2/repos/${encodeURIComponent(repoId)}/write`, {
                message: `import artifact ${path} from OpenAI`,
                puts: [{ path, base64: bytesToBase64(bytes) }],
              });
              artifacts++;
            } catch (err) {
              warnings.push(`${what}: artifact ${path}: ${upstreamFailure(err)}`);
            }
          }
        }
        importedSessions.add(id);
        sessions.imported.push({ id, items: items.length, history_messages: history.length, turns: turns.length, artifacts });
      } catch (err) {
        sessions.skipped.push({ id, reason: upstreamFailure(err) });
      }
    }
  }

  // -- Automations: those that target an imported session, and those that create a new session on each run --
  if (want("automations")) {
    const list = await listAll(api, "/agents/automations", "&order=asc").catch((err) => {
      warnings.push(`automations: ${upstreamFailure(err)}`);
      return [] as Json[];
    });
    for (const a of list) {
      const target = (a.target ?? {}) as Json;
      const id = safeId(a.id);
      const what = `automation ${String(id ?? a.id)}`;
      if (a.status === "completed") {
        automations.skipped.push({ id: a.id ?? null, reason: "a completed one-time automation has nothing left to run" });
        continue;
      }
      let importedTarget: Json;
      if (target.type === "existing_session") {
        if (!importedSessions.has(String(target.session_id))) {
          automations.skipped.push({ id: a.id ?? null, reason: "its target session was not imported" });
          continue;
        }
        importedTarget = { type: "existing_session", session_id: target.session_id, instructions: target.instructions };
      } else if (target.type === "new_session") {
        const built = newSessionTargetFor(target, what, warnings, reentry, vmSizesSupported(ctx.env));
        if ("skip" in built) {
          automations.skipped.push({ id: a.id ?? null, reason: built.skip });
          continue;
        }
        importedTarget = built.target;
      } else {
        automations.skipped.push({ id: a.id ?? null, reason: `unknown target type ${String(target.type)}` });
        continue;
      }
      if (dryRun) {
        automations.imported.push(String(id));
        continue;
      }
      const call = (path: string, body: Json) =>
        Promise.resolve(
          ctx.internal(
            new Request(`${ctx.origin}/openai/v1${path}`, {
              method: "POST",
              headers: { authorization: `Bearer ${ctx.bearer}`, "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
            ctx.env,
            ctx.exec,
          ),
        ).catch(() => null);
      const res = await call("/agents/automations", {
        name: a.name,
        type: a.type,
        ...(a.type === "periodic" ? { expression: a.expression, timezone: a.timezone } : { run_at: a.run_at }),
        target: importedTarget,
        metadata: a.metadata ?? {},
      });
      const created = res && res.ok ? ((await res.json()) as Json) : null;
      if (!created?.id) {
        let reason = `could not be created (HTTP ${res?.status ?? 0})`;
        if (res && !res.ok) {
          const err = ((await res.json().catch(() => null)) as { error?: { message?: string } } | null)?.error;
          if (err?.message) reason = `could not be created: ${err.message.slice(0, 300)}`;
        }
        automations.skipped.push({ id: a.id ?? null, reason });
        continue;
      }
      // A paused automation stays paused.
      if (a.status === "paused") {
        const paused = await call(`/agents/automations/${String(created.id)}/pause`, {});
        if (!paused?.ok) warnings.push(`${what}: was paused in OpenAI but could not be paused here (HTTP ${paused?.status ?? 0}); it is active`);
      }
      automations.imported.push(String(created.id));
    }
  }

  // -- Vaults: listed so their secrets can be entered again; values never leave OpenAI. --
  if (want("vaults")) {
    const vaults = await listAll(api, "/vaults").catch((err) => {
      warnings.push(`vaults: ${upstreamFailure(err)}`);
      return [] as Json[];
    });
    for (const v of vaults) {
      const vid = safeId(v.id);
      const creds = vid
        ? await listAll(api, `/vaults/${vid}/credentials`).catch(() => [] as Json[])
        : [];
      (report.vaults as Json[]).push({
        id: v.id ?? null,
        name: v.name ?? null,
        needs_reentry: true,
        next_step:
          "Create the vault in camelRun (POST /vaults) and re-enter each static_bearer, mcp_oauth and environment_variable " +
          "credential (POST /vaults/{id}/credentials; an environment_variable with the same secret_name and networking)",
        credentials: creds.map((cr) => ({
          id: cr.id ?? null,
          name: cr.name ?? null,
          type: (cr.auth as Json | undefined)?.type ?? null,
          mcp_server_url: (cr.auth as Json | undefined)?.mcp_server_url ?? null,
          ...((cr.auth as Json | undefined)?.type === "environment_variable"
            ? { secret_name: (cr.auth as Json).secret_name ?? null, networking: (cr.auth as Json).networking ?? null }
            : {}),
        })),
      });
    }
  }
  return report;
}
