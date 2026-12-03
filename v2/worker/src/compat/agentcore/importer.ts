/**
 * `POST /v2/import/agentcore`: copy an AWS Bedrock AgentCore account into the calling camelRun tenant.
 *
 * It reads, with customer-supplied short-lived credentials (an STS session, or long-term keys used for exactly one
 * STS AssumeRole call), the control plane (`bedrock-agentcore-control`) and the Memory data plane
 * (`bedrock-agentcore`), then recreates what camelRun can hold:
 *   agent runtime  → camelRun definition (model and instructions when declared in env vars; the code is not moved)
 *   harness        → camelRun definition (model, system prompt, remote MCP tools)
 *   gateway target → MCP server (mcpServer targets) attached to the imported definitions
 *   memory         → AgentCore Memory facade (same ids), plus one keyed agent per memory session with its
 *                    conversation as history, plus a tenant skill holding the long-term records as notes
 * and returns a report of everything that cannot move.
 *
 * Credential hygiene: credentials live only in this request's memory. They are never written to storage, logs,
 * the report or error messages (every outbound error string is scrubbed). Outbound calls go only to
 * `https://<service>.<region>.amazonaws.com`, without redirects.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpBody, HttpClientRequest } from "effect/http";
import * as Schema from "effect/Schema";
import { EgressHttpClient } from "../../effect/egress.ts";
import type { Env } from "../../types.ts";
import { AwsError, compatFailure, validation } from "./errors.ts";
import { BodyTooLargeError, jsonBytes, readTextLimitedEffect } from "./body.ts";
import { agentCoreStub } from "./caller.ts";
import { signSigV4, type AwsCredentials } from "./sigv4.ts";
import { LIMITS, newEventId, type Json, type JsonObject, type MemoryResource, type StoredEvent, type StoredRecord } from "./store.ts";
import { importedStrategies, NAMESPACE_RE, parseTimestamp, validateMetadataMap } from "./memory.ts";

export type InternalFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
const MAX_BODY = 64 * 1024;
/** One AWS JSON response, one STS response (bytes, enforced while streaming). */
const MAX_AWS_RESPONSE = 16 * 1024 * 1024;
const MAX_STS_RESPONSE = 64 * 1024;
/** What one session's events, and one memory's records, may add up to in this request's memory. */
const SESSION_EVENT_BYTES = 24 * 1024 * 1024;
/** What one listing of summaries (gateways, runtimes, actors, sessions, ...) may read in all. */
const LIST_BYTES = 8 * 1024 * 1024;
const MEMORY_RECORD_BYTES = 24 * 1024 * 1024;
const DEFAULT_LIMITS = { sessions: 200, eventsPerSession: 1000, records: 5000, pages: 50 };
const SKILL_BYTES = 480 * 1024;
const AWS_TIMEOUT_MS = 30_000;
const JsonText = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownSync(JsonText);

interface ImportOptions {
  region: string;
  credentials: AwsCredentials;
  assumeRole?: { roleArn: string; externalId?: string };
  include: { runtimes: Selector; harnesses: Selector; memories: Selector; gateways: Selector };
  modelMap: Record<string, string>;
  /** The model for resources whose AgentCore model has no modelMap entry; without it such a resource fails. */
  defaultModel?: string;
  /** Write placeholder instructions for a resource that declares none; without it such a resource fails. */
  placeholderInstructions: boolean;
  sessionDefinition?: string;
  sessions: boolean;
  copyMcpHeaders: boolean;
  dryRun: boolean;
  limits: typeof DEFAULT_LIMITS;
}
type Selector = boolean | string[];

export interface ImportReport {
  dryRun: boolean;
  region: string;
  source: { accountId?: string; credentialKind: "sts-session" | "assumed-role" };
  created: {
    definitions: Array<{ slug: string; from: string; model?: string; mcpServers: string[]; instructionsFrom: string }>;
    memories: Array<{ memoryId: string; name: string; events: number; records: number; strategies: number }>;
    sessions: Array<{ key: string; agentId?: string; memoryId: string; actorId: string; sessionId: string; messages: number; alreadyImported?: boolean }>;
    skills: Array<{ slug: string; memoryId: string; records: number }>;
    mcpServers: Array<{ name: string; url: string; from: string; attachedTo: string[] }>;
  };
  cannotMove: Array<{ resource: string; what: string; reason: string }>;
  manualSteps: string[];
  warnings: string[];
  errors: Array<{ step: string; type: string; message: string }>;
  truncated: string[];
}

// ---------------- secret hygiene ----------------

class Scrubber {
  private readonly secrets: string[] = [];
  add(...values: Array<string | undefined>) {
    for (const v of values) if (v && v.length >= 8) this.secrets.push(v);
  }
  clean(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join("[REDACTED]");
    // Any AWS access key id or long base64 blob that slipped into an upstream message.
    return out.replace(/\b(AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}\b/g, "[REDACTED]").replace(/[A-Za-z0-9/+=]{120,}/g, "[REDACTED]").slice(0, 500);
  }
}

// ---------------- AWS client ----------------

export function assertAwsUrl(url: URL): void {
  if (url.protocol !== "https:" || url.username || url.password || url.port || !/^[a-z0-9.-]+\.amazonaws\.com$/.test(url.hostname)) {
    throw new AwsError(400, "ValidationException", "The importer only calls https://*.amazonaws.com", "FieldValidationFailed");
  }
}

class AwsCallError extends Error {
  readonly status: number;
  readonly type: string;
  constructor(status: number, type: string, message: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

class AwsClient {
  private creds: AwsCredentials;
  private readonly region: string;
  private readonly scrub: Scrubber;
  private readonly egress: EgressHttpClient["Service"];
  constructor(creds: AwsCredentials, region: string, scrub: Scrubber, egress: EgressHttpClient["Service"]) {
    this.creds = creds;
    this.region = region;
    this.scrub = scrub;
    this.egress = egress;
  }

  setCredentials(creds: AwsCredentials) {
    this.creds = creds;
  }

  /**
   * One signed JSON call. `maxBytes` (default 16 MiB) is the most of the response body that will be read; a budget
   * smaller than the per-response cap that runs out raises `BudgetExceeded`, which callers report as truncation.
   */
  async call(host: "control" | "data", method: "GET" | "POST", path: string, opts: { query?: Record<string, string | undefined>; body?: unknown; maxBytes?: number } = {}): Promise<JsonObject> {
    const service = host === "control" ? "bedrock-agentcore-control" : "bedrock-agentcore";
    const url = new URL(`https://${service}.${this.region}.amazonaws.com${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    assertAwsUrl(url);
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers = await signSigV4({
      method, url, body, credentials: this.creds, region: this.region, service: "bedrock-agentcore",
      headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    });
    return this.send(url, method, headers, body, Math.min(opts.maxBytes ?? MAX_AWS_RESPONSE, MAX_AWS_RESPONSE));
  }

  async assumeRole(roleArn: string, externalId?: string): Promise<AwsCredentials> {
    const url = new URL(`https://sts.${this.region}.amazonaws.com/`);
    assertAwsUrl(url);
    const form = new URLSearchParams({ Action: "AssumeRole", Version: "2011-06-15", RoleArn: roleArn, RoleSessionName: "camelrun-agentcore-import", DurationSeconds: "900" });
    if (externalId) form.set("ExternalId", externalId);
    const body = form.toString();
    const headers = await signSigV4({ method: "POST", url, body, credentials: this.creds, region: this.region, service: "sts", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" } });
    const { response: res, text } = await Effect.runPromise(this.fetchText(url, "POST", headers, body, MAX_STS_RESPONSE, "STS"));
    if (res.status < 200 || res.status >= 300) {
      const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? `HTTP${res.status}`;
      const msg = /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? "AssumeRole failed";
      throw new AwsCallError(res.status, code, this.scrub.clean(msg));
    }
    const pick = (tag: string) => new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(text)?.[1];
    const accessKeyId = pick("AccessKeyId");
    const secretAccessKey = pick("SecretAccessKey");
    const sessionToken = pick("SessionToken");
    if (!accessKeyId || !secretAccessKey || !sessionToken) throw new AwsCallError(502, "MalformedResponse", "STS AssumeRole returned no credentials");
    this.scrub.add(accessKeyId, secretAccessKey, sessionToken);
    return { accessKeyId, secretAccessKey, sessionToken };
  }

  /** Bytes of AWS response bodies read so far (budgets for one session / one memory are taken from this). */
  bytesRead = 0;

  private readonly fetchText = Effect.fn("AgentCore.fetchAwsText")(function*(
    this: AwsClient,
    url: URL, method: "GET" | "POST", headers: Record<string, string>, body: string | undefined,
    maxBytes: number, what: "AWS" | "STS", cap = maxBytes,
  ) {
    const request = HttpClientRequest.make(method)(url.toString(), {
      headers,
      body: body === undefined ? undefined : HttpBody.raw(body, { contentType: headers["content-type"] }),
    });
    let receivedHeaders = false;
    const fetchWithoutRedirects: typeof fetch = async (input, init) => {
      const response = await fetch(input, { ...init, redirect: "manual" });
      receivedHeaders = true;
      if (response.status >= 300 && response.status < 400 && response.body) {
        await response.body.cancel().catch(() => {});
        return new Response(null, { status: response.status, headers: response.headers });
      }
      return response;
    };
    const result = yield* this.egress.fetchWithPolicy(request, {
      attemptTimeoutMs: AWS_TIMEOUT_MS,
      totalTimeoutMs: AWS_TIMEOUT_MS,
      maxResponseBytes: maxBytes,
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetchWithoutRedirects),
      Effect.withTracerEnabled(false),
      Effect.mapError((error) => {
        if (error._tag === "PayloadTooLargeError") {
          if (maxBytes < cap) return new AwsCallError(502, "BudgetExceeded", `${what} response over the remaining ${maxBytes} byte budget; not read`);
          return new AwsCallError(502, "ResponseTooLarge", `${what} response over ${maxBytes} bytes; not read`);
        }
        return new AwsCallError(502, "NetworkError", receivedHeaders
          ? `${what} response could not be read`
          : `Could not reach ${url.hostname}`);
      }),
    );
    if (result.response.status >= 300 && result.response.status < 400) {
      return yield* Effect.fail(new AwsCallError(502, "UnexpectedRedirect", `${url.hostname} answered with a redirect; not followed`));
    }
    this.bytesRead += result.bytes.byteLength;
    return { response: result.response, text: new TextDecoder().decode(result.bytes) };
  });

  private async send(url: URL, method: "GET" | "POST", headers: Record<string, string>, body: string | undefined, maxBytes: number): Promise<JsonObject> {
    const { response: res, text } = await Effect.runPromise(this.fetchText(url, method, headers, body, maxBytes, "AWS", MAX_AWS_RESPONSE));
    const ok = res.status >= 200 && res.status < 300;
    let json: JsonObject = {};
    try {
      json = text ? (decodeJson(text) as JsonObject) : {};
    } catch {
      if (ok) throw new AwsCallError(502, "MalformedResponse", "AWS returned non-JSON");
    }
    if (!ok) {
      const type = (res.headers["x-amzn-errortype"] ?? String(json.__type ?? json.code ?? `HTTP${res.status}`)).split(":")[0]!.split("#").pop()!;
      const message = String(json.message ?? json.Message ?? "AWS request failed");
      throw new AwsCallError(res.status, this.scrub.clean(type), this.scrub.clean(message));
    }
    return json;
  }
}

// ---------------- request parsing ----------------

function selector(v: unknown, field: string): Selector {
  if (v === undefined) return true;
  if (typeof v === "boolean") return v;
  if (Array.isArray(v) && v.length <= 100 && v.every((s) => typeof s === "string" && s.length > 0 && s.length <= 256)) return v as string[];
  throw validation(`include.${field} must be a boolean or a list of ids`);
}

function selected(sel: Selector, ...ids: Array<string | undefined>): boolean {
  if (sel === true) return true;
  if (sel === false) return false;
  return ids.some((id) => id !== undefined && sel.includes(id));
}

export function parseImportRequest(raw: unknown): ImportOptions {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw validation("Body must be a JSON object", "CannotParse");
  const b = raw as Record<string, unknown>;
  const region = typeof b.region === "string" && REGION_RE.test(b.region) ? b.region : null;
  if (!region) throw validation("`region` must be an AWS region such as us-east-1");
  const c = b.credentials as Record<string, unknown> | undefined;
  if (!c || typeof c !== "object") throw validation("`credentials` is required: { accessKeyId, secretAccessKey, sessionToken }");
  const accessKeyId = typeof c.accessKeyId === "string" && /^[A-Z0-9]{16,128}$/.test(c.accessKeyId) ? c.accessKeyId : null;
  const secretAccessKey = typeof c.secretAccessKey === "string" && c.secretAccessKey.length >= 16 && c.secretAccessKey.length <= 256 ? c.secretAccessKey : null;
  const sessionToken = c.sessionToken === undefined ? undefined : typeof c.sessionToken === "string" && c.sessionToken.length <= 8192 ? c.sessionToken : null;
  if (!accessKeyId || !secretAccessKey || sessionToken === null) throw validation("`credentials` must hold accessKeyId, secretAccessKey and optionally sessionToken");
  let assumeRole: ImportOptions["assumeRole"];
  if (b.assumeRole !== undefined) {
    const a = b.assumeRole as Record<string, unknown>;
    if (!a || typeof a.roleArn !== "string" || !/^arn:aws(-[a-z]+)?:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/.test(a.roleArn)) throw validation("`assumeRole.roleArn` must be an IAM role ARN");
    if (a.externalId !== undefined && (typeof a.externalId !== "string" || a.externalId.length > 1224)) throw validation("`assumeRole.externalId` must be a string");
    assumeRole = { roleArn: a.roleArn, externalId: a.externalId as string | undefined };
  }
  // Long-term keys (no session token) are accepted only to make one AssumeRole call.
  if (!sessionToken && !assumeRole) {
    throw validation("Send temporary credentials (an STS session with sessionToken), or long-term keys together with `assumeRole` so they are used for a single 15-minute AssumeRole call.");
  }
  const inc = (b.include ?? {}) as Record<string, unknown>;
  const modelMap: Record<string, string> = {};
  if (b.modelMap !== undefined) {
    if (!b.modelMap || typeof b.modelMap !== "object" || Array.isArray(b.modelMap)) throw validation("`modelMap` must map AWS model ids to camelRun model ids");
    for (const [k, v] of Object.entries(b.modelMap as Record<string, unknown>)) {
      if (typeof v !== "string" || !v || v.length > 200) throw validation(`modelMap['${k}'] must be a camelRun model id`);
      modelMap[k] = v;
    }
  }
  const lim = (b.limits ?? {}) as Record<string, unknown>;
  const limit = (k: keyof typeof DEFAULT_LIMITS, max: number) => {
    const v = lim[k];
    if (v === undefined) return DEFAULT_LIMITS[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) throw validation(`limits.${k} must be an integer from 0 to ${max}`);
    return v;
  };
  const slug = (v: unknown, f: string) => {
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(v)) throw validation(`\`${f}\` must be a definition slug`);
    return v;
  };
  return {
    region,
    credentials: { accessKeyId, secretAccessKey, sessionToken },
    assumeRole,
    include: { runtimes: selector(inc.runtimes, "runtimes"), harnesses: selector(inc.harnesses, "harnesses"), memories: selector(inc.memories, "memories"), gateways: selector(inc.gateways, "gateways") },
    modelMap,
    defaultModel: typeof b.defaultModel === "string" && b.defaultModel ? b.defaultModel : undefined,
    placeholderInstructions: b.placeholderInstructions === true,
    sessionDefinition: slug(b.sessionDefinition, "sessionDefinition"),
    sessions: b.sessions !== false,
    copyMcpHeaders: b.copyMcpHeaders === true,
    dryRun: b.dryRun === true,
    limits: { sessions: limit("sessions", 2000), eventsPerSession: limit("eventsPerSession", 10_000), records: limit("records", 50_000), pages: limit("pages", 500) },
  };
}

// ---------------- translation helpers (pure, exported for tests and docs) ----------------

export function definitionSlug(kind: "runtime" | "harness", name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "agent";
  return kind === "runtime" ? `agentcore-${base}` : `agentcore-harness-${base}`;
}

const MODEL_ENV = /^(BEDROCK_)?(MODEL|MODEL_ID|LLM_MODEL|MODEL_NAME|LLM_MODEL_ID|AGENT_MODEL)$/i;
const PROMPT_ENV = /^(SYSTEM_PROMPT|INSTRUCTIONS|AGENT_INSTRUCTIONS|AGENT_SYSTEM_PROMPT|PROMPT)$/i;

export function inferFromEnv(env: Record<string, string> | undefined): { model?: string; instructions?: string; otherNames: string[] } {
  const out: { model?: string; instructions?: string; otherNames: string[] } = { otherNames: [] };
  for (const [k, v] of Object.entries(env ?? {})) {
    if (MODEL_ENV.test(k) && !out.model) out.model = v;
    else if (PROMPT_ENV.test(k) && !out.instructions) out.instructions = v;
    else out.otherNames.push(k);
  }
  return out;
}

/**
 * camelRun agent key for an imported memory session. It is derived from the full source memory ARN (partition,
 * region, account and memory id) plus the actor and session ids, so two AWS sources never share an agent and
 * re-importing the same source finds the same agent. The memory name is a readable prefix only.
 */
export async function sessionAgentKey(memoryArn: string, memoryName: string, actorId: string, sessionId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`agentcore-session\u0000${memoryArn}\u0000${actorId}\u0000${sessionId}`)));
  const label = memoryName.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 40) || "memory";
  return `agentcore.${label}.${[...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Skill slug for an imported memory's records: `agentcore/memory-<name>-<digest>`, the digest over the full source
 * memory ARN. Two sources (or two memory names that normalize alike) never share or replace a skill; re-importing
 * the same source writes the same skill.
 */
export async function memorySkillSlug(memoryArn: string, memoryName: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`agentcore-skill\u0000${memoryArn}`)));
  const label = memoryName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "memory";
  return `agentcore/memory-${label}-${[...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The ARN of a source memory, from GetMemory or (if AWS omitted it) from what we know. */
export function sourceMemoryArn(arn: unknown, region: string, accountId: string | undefined, memoryId: string): string {
  if (typeof arn === "string" && /^arn:aws[a-z-]*:bedrock-agentcore:[a-z0-9-]+:\d{12}:memory\/[A-Za-z0-9_-]+$/.test(arn)) return arn;
  return `arn:aws:bedrock-agentcore:${region}:${accountId ?? "unknown"}:memory/${memoryId}`;
}

interface HistoryMessage {
  seq: number;
  runId: null;
  role: "user" | "assistant" | "tool";
  content: { text?: string; toolCalls?: Array<{ id: string; name: string; argumentsJson: string; args: Record<string, unknown> }>; toolCallId?: string; toolName?: string; isError?: boolean; meta?: Record<string, unknown> };
  tokensEst: number;
  createdAt: number;
}

/**
 * Turn AgentCore conversational events (oldest first) into camelRun history. Understands plain text turns and the
 * Strands session-manager encoding (a JSON SessionMessage in the text, with toolUse/toolResult blocks).
 */
export function eventsToHistory(events: StoredEvent[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  const toolNames = new Map<string, string>();
  const push = (m: Omit<HistoryMessage, "seq" | "runId" | "tokensEst">) => {
    const size = JSON.stringify(m.content).length;
    out.push({ seq: out.length + 1, runId: null, tokensEst: Math.ceil(size / 4), ...m });
  };
  for (const ev of events) {
    for (const item of ev.payload) {
      const conv = (item as JsonObject)?.conversational as JsonObject | undefined;
      if (!conv) continue;
      const role = String(conv.role);
      const text = String((conv.content as JsonObject)?.text ?? "");
      const meta = { agentcore: { eventId: ev.eventId } };
      let strands: { role?: string; content?: Array<Record<string, unknown>> } | null = null;
      if (text.startsWith("{")) {
        try {
          const parsed = JSON.parse(text) as { message?: { role?: string; content?: Array<Record<string, unknown>> } };
          if (parsed?.message && Array.isArray(parsed.message.content)) strands = parsed.message;
        } catch {
          strands = null;
        }
      }
      if (!strands) {
        if (role === "USER") push({ role: "user", content: { text, meta }, createdAt: ev.eventTimestamp });
        else if (role === "ASSISTANT") push({ role: "assistant", content: { text, meta }, createdAt: ev.eventTimestamp });
        else if (role === "TOOL") push({ role: "user", content: { text: `[tool output]\n${text}`, meta }, createdAt: ev.eventTimestamp });
        continue;
      }
      const texts: string[] = [];
      const calls: NonNullable<HistoryMessage["content"]["toolCalls"]> = [];
      const results: Array<{ id: string; text: string; isError: boolean }> = [];
      for (const block of strands.content ?? []) {
        if (typeof block.text === "string") texts.push(block.text);
        const tu = block.toolUse as { toolUseId?: string; name?: string; input?: unknown } | undefined;
        if (tu?.toolUseId && tu.name) {
          const args = tu.input && typeof tu.input === "object" ? (tu.input as Record<string, unknown>) : {};
          calls.push({ id: tu.toolUseId, name: tu.name, argumentsJson: JSON.stringify(args), args });
          toolNames.set(tu.toolUseId, tu.name);
        }
        const tr = block.toolResult as { toolUseId?: string; status?: string; content?: Array<Record<string, unknown>> } | undefined;
        if (tr?.toolUseId) {
          const t = (tr.content ?? []).map((c) => (typeof c.text === "string" ? c.text : c.json !== undefined ? JSON.stringify(c.json) : "")).join("\n");
          results.push({ id: tr.toolUseId, text: t, isError: tr.status === "error" });
        }
      }
      const r = strands.role === "assistant" ? "assistant" : "user";
      if (results.length > 0) {
        for (const res of results) {
          push({ role: "tool", content: { toolCallId: res.id, toolName: toolNames.get(res.id) ?? "tool", text: res.text, isError: res.isError, meta }, createdAt: ev.eventTimestamp });
        }
        if (texts.length) push({ role: "user", content: { text: texts.join("\n"), meta }, createdAt: ev.eventTimestamp });
      } else if (r === "assistant") {
        push({ role: "assistant", content: { ...(texts.length ? { text: texts.join("\n") } : {}), ...(calls.length ? { toolCalls: calls } : {}), meta }, createdAt: ev.eventTimestamp });
      } else if (texts.length) {
        push({ role: "user", content: { text: texts.join("\n"), meta }, createdAt: ev.eventTimestamp });
      }
    }
  }
  // A tool call without a result cannot be replayed; drop the dangling calls at the tail.
  const answered = new Set(out.filter((m) => m.role === "tool").map((m) => m.content.toolCallId));
  for (const m of out) if (m.content.toolCalls) m.content.toolCalls = m.content.toolCalls.filter((c) => answered.has(c.id));
  return out.filter((m) => m.role !== "assistant" || m.content.text || (m.content.toolCalls && m.content.toolCalls.length > 0)).map((m, i) => ({ ...m, seq: i + 1 }));
}

/** Render long-term records into skill markdown + per-namespace reference files, within the skill size cap. */
export function recordsToSkill(memory: { id: string; name: string }, records: StoredRecord[]): { markdown: string; files: Record<string, string>; included: number } {
  const byNs = new Map<string, StoredRecord[]>();
  for (const r of records) {
    const ns = r.namespaces[0] ?? "/";
    if (!byNs.has(ns)) byNs.set(ns, []);
    byNs.get(ns)!.push(r);
  }
  const files: Record<string, string> = {};
  let bytes = 0;
  let included = 0;
  const index: string[] = [];
  let n = 0;
  for (const [ns, list] of [...byNs.entries()].sort()) {
    if (n >= 49) break;
    const lines: string[] = [`# Namespace ${ns}`, ""];
    for (const r of list) {
      const line = `- ${r.content.text.replace(/\s+/g, " ").trim()} (record ${r.memoryRecordId}, strategy ${r.memoryStrategyId}, ${new Date(r.createdAt).toISOString().slice(0, 10)})`;
      if (bytes + line.length + 1 > SKILL_BYTES) break;
      lines.push(line);
      bytes += line.length + 1;
      included++;
    }
    const file = `references/ns-${String(++n).padStart(2, "0")}.md`;
    files[file] = `${lines.join("\n")}\n`;
    index.push(`- \`${ns}\`: ${list.length} records, in ${file}`);
  }
  const markdown = [
    "---",
    `name: agentcore-memory-${memory.name}`.slice(0, 120),
    `description: Long-term memory records imported from AgentCore Memory ${memory.id}. Search before answering questions about past users, preferences or facts.`,
    "tags: [agentcore, memory, imported]",
    "---",
    "",
    `# AgentCore memory ${memory.name}`,
    "",
    "Records imported from AWS Bedrock AgentCore. Each namespace is one reference file. Namespaces under `/actors/<id>/` or",
    "`/actor/<id>/` belong to one end user: only use them for that user.",
    "",
    ...index,
    "",
  ].join("\n");
  return { markdown, files, included };
}

// ---------------- the import ----------------

interface Ctx {
  env: Env;
  exec: ExecutionContext;
  internal: InternalFetch;
  origin: string;
  bearer: string;
  tenantId: string;
}

async function camel(ctx: Ctx, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await ctx.internal(new Request(`${ctx.origin}${path}`, {
    method,
    headers: { authorization: `Bearer ${ctx.bearer}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), ctx.env, ctx.exec);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = (json.error ?? {}) as { code?: string; message?: string };
    throw new AwsCallError(res.status, `camelRun.${err.code ?? res.status}`, err.message ?? "camelRun call failed");
  }
  return { status: res.status, json };
}

/**
 * Follow `nextToken` for at most `limits.pages` pages and LIST_BYTES of responses. Each page may read only what is
 * left of that budget. Stops (and says so in `report.truncated`) at either limit or when AWS hands back a cursor it
 * already gave, which would otherwise loop.
 */
async function paginate(aws: AwsClient, limits: { pages: number }, report: ImportReport, label: string, fetchPage: (nextToken: string | undefined, maxBytes: number) => Promise<JsonObject>, key: string): Promise<JsonObject[]> {
  const items: JsonObject[] = [];
  const cursors = new Set<string>();
  const start = aws.bytesRead;
  let next: string | undefined;
  for (let page = 0; page < limits.pages; page++) {
    const left = LIST_BYTES - (aws.bytesRead - start);
    if (left <= 0) {
      report.truncated.push(`${label}: stopped after ${LIST_BYTES} bytes`);
      return items;
    }
    let res: JsonObject;
    try {
      res = await fetchPage(next, left);
    } catch (err) {
      if (err instanceof AwsCallError && err.type === "BudgetExceeded") {
        report.truncated.push(`${label}: stopped after ${LIST_BYTES} bytes`);
        return items;
      }
      throw err;
    }
    for (const it of (res[key] as JsonObject[] | undefined) ?? []) items.push(it);
    next = typeof res.nextToken === "string" && res.nextToken ? res.nextToken : undefined;
    if (!next) return items;
    if (cursors.has(next)) {
      report.truncated.push(`${label}: AWS repeated a nextToken; stopped after ${page + 1} pages`);
      return items;
    }
    cursors.add(next);
  }
  report.truncated.push(`${label}: stopped after ${limits.pages} pages`);
  return items;
}

/** A resource the import refuses to write rather than fill with a guess (an unmapped model, no instructions). */
export class ImportRefusal extends Error {
  readonly code: "agentcore_model_unmapped" | "agentcore_instructions_missing";
  constructor(code: "agentcore_model_unmapped" | "agentcore_instructions_missing", message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The camelRun model for an AgentCore model: its modelMap entry, else the explicit defaultModel. An unmapped model
 * with no defaultModel fails the resource (agentcore_model_unmapped); it never becomes the tenant's default model.
 * A resource that names no model gets defaultModel when given, else none (the definition then names no model).
 */
export function modelFor(opts: Pick<ImportOptions, "modelMap" | "defaultModel">, awsModel: string | undefined, report: ImportReport, resource: string): string | undefined {
  if (awsModel && opts.modelMap[awsModel]) return opts.modelMap[awsModel];
  if (awsModel && !opts.defaultModel) {
    throw new ImportRefusal("agentcore_model_unmapped", `${resource}: model '${awsModel}' has no camelRun mapping. Pass modelMap (or defaultModel) to choose one.`);
  }
  if (awsModel) report.manualSteps.push(`${resource}: model '${awsModel}' has no camelRun mapping; used defaultModel ${opts.defaultModel}.`);
  return opts.defaultModel;
}

/** The resource's own instructions, else a placeholder only when placeholderInstructions is set. */
export function instructionsFor(opts: Pick<ImportOptions, "placeholderInstructions">, declared: string | undefined, placeholder: string, resource: string): string {
  if (declared) return declared;
  if (!opts.placeholderInstructions) {
    throw new ImportRefusal("agentcore_instructions_missing", `${resource}: declares no system prompt. Pass placeholderInstructions: true to import it with placeholder instructions.`);
  }
  return placeholder;
}

export const runAgentCoreImportEffect = Effect.fn("AgentCore.import")(function*(ctx: Ctx, rawBody: unknown) {
  const opts = yield* Effect.try({ try: () => parseImportRequest(rawBody), catch: compatFailure });
  const egress = yield* EgressHttpClient;
  const clock = yield* Clock.Clock;
  return yield* Effect.tryPromise({
    try: () => importResources(ctx, opts, egress, () => clock.currentTimeMillisUnsafe()),
    catch: compatFailure,
  });
});

export function runAgentCoreImport(ctx: Ctx, rawBody: unknown): Promise<ImportReport> {
  return Effect.runPromise(runAgentCoreImportEffect(ctx, rawBody).pipe(Effect.provide(EgressHttpClient.layer)));
}

async function importResources(ctx: Ctx, opts: ImportOptions, egress: EgressHttpClient["Service"], nowMillis: () => number): Promise<ImportReport> {
  const scrub = new Scrubber();
  scrub.add(opts.credentials.accessKeyId, opts.credentials.secretAccessKey, opts.credentials.sessionToken);
  const report: ImportReport = {
    dryRun: opts.dryRun, region: opts.region,
    source: { credentialKind: opts.assumeRole ? "assumed-role" : "sts-session" },
    created: { definitions: [], memories: [], sessions: [], skills: [], mcpServers: [] },
    cannotMove: [], manualSteps: [], warnings: [], errors: [], truncated: [],
  };
  const aws = new AwsClient(opts.credentials, opts.region, scrub, egress);
  const fail = (step: string, err: unknown) => {
    if (err instanceof ImportRefusal) report.errors.push({ step, type: err.code, message: scrub.clean(err.message) });
    else if (err instanceof AwsCallError) report.errors.push({ step, type: err.type, message: scrub.clean(err.message) });
    else if (err instanceof AwsError) report.errors.push({ step, type: err.type, message: scrub.clean(err.message) });
    else report.errors.push({ step, type: "InternalError", message: "Unexpected error" });
  };

  if (opts.assumeRole) {
    try {
      aws.setCredentials(await aws.assumeRole(opts.assumeRole.roleArn, opts.assumeRole.externalId));
    } catch (err) {
      fail("sts:AssumeRole", err);
      return report;
    }
  }
  const accountFrom = (arn: unknown) => {
    const m = typeof arn === "string" ? /^arn:aws[^:]*:[^:]+:[^:]*:(\d{12}):/.exec(arn) : null;
    if (m && !report.source.accountId) report.source.accountId = m[1];
  };

  // ---- gateways first, so their MCP servers can be attached to the definitions ----
  const gatewayServers: Array<{ name: string; url: string; from: string; gatewayArn?: string; headers?: Record<string, string> }> = [];
  if (opts.include.gateways !== false) {
    try {
      const gws = await paginate(aws, opts.limits, report, "ListGateways", (t, maxBytes) => aws.call("control", "GET", "/gateways/", { maxBytes, query: { maxResults: "100", nextToken: t } }), "items");
      for (const gs of gws) {
        const gwId = String(gs.gatewayId);
        if (!selected(opts.include.gateways, gwId, String(gs.name))) continue;
        try {
          const gw = await aws.call("control", "GET", `/gateways/${encodeURIComponent(gwId)}/`);
          accountFrom(gw.gatewayArn);
          if (gw.gatewayUrl) {
            report.manualSteps.push(`Gateway ${gw.name}: its own MCP endpoint ${gw.gatewayUrl} keeps working while it stays on AWS; add it as a camelRun MCP server with an auth header if you want every target at once (authorizer: ${gw.authorizerType}).`);
          }
          if (gw.policyEngineConfiguration) report.cannotMove.push({ resource: `gateway/${gw.name}`, what: "policy engine", reason: "AgentCore Policy (Cedar) has no camelRun equivalent; use tools with requiresApproval or MCP allowTools" });
          if (gw.interceptorConfigurations) report.cannotMove.push({ resource: `gateway/${gw.name}`, what: "interceptors", reason: "Lambda interceptors run on AWS" });
          const targets = await paginate(aws, opts.limits, report, `ListGatewayTargets ${gw.name}`, (t, maxBytes) => aws.call("control", "GET", `/gateways/${encodeURIComponent(gwId)}/targets/`, { maxBytes, query: { maxResults: "100", nextToken: t } }), "items");
          for (const ts of targets) {
            const tgt = await aws.call("control", "GET", `/gateways/${encodeURIComponent(gwId)}/targets/${encodeURIComponent(String(ts.targetId))}/`);
            const resource = `gateway/${gw.name}/target/${tgt.name}`;
            const mcp = ((tgt.targetConfiguration as JsonObject | undefined)?.mcp ?? {}) as JsonObject;
            const http = (tgt.targetConfiguration as JsonObject | undefined)?.http;
            const creds = (tgt.credentialProviderConfigurations as JsonObject[] | undefined) ?? [];
            const credTypes = creds.map((c) => String(c.credentialProviderType)).filter((t) => t !== "GATEWAY_IAM_ROLE");
            const mcpServer = mcp.mcpServer as JsonObject | undefined;
            if (mcpServer?.endpoint && typeof mcpServer.endpoint === "string" && mcpServer.endpoint.startsWith("https://")) {
              const name = `${gw.name}-${tgt.name}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64);
              gatewayServers.push({ name, url: mcpServer.endpoint, from: resource, gatewayArn: String(gw.gatewayArn ?? "") });
              if (credTypes.length) report.manualSteps.push(`${resource}: the MCP server needs ${credTypes.join(", ")} credentials. Add them as MCP headers or a camelRun provider key; AgentCore Identity secrets cannot be exported.`);
            } else if (mcp.openApiSchema) {
              report.cannotMove.push({ resource, what: "OpenAPI target", reason: "camelRun has no OpenAPI-to-MCP gateway; serve the API through an MCP server, or declare the operations you need as camelRun custom tools (webhook tools) with their JSON schemas" });
            } else if (mcp.smithyModel) {
              report.cannotMove.push({ resource, what: "Smithy target", reason: "AWS-service tools are signed by the gateway's IAM role; wrap them in an MCP server or webhook tool that you host" });
            } else if (mcp.lambda) {
              report.cannotMove.push({ resource, what: "Lambda target", reason: "The Lambda stays on AWS. Front it with an HTTPS endpoint and register it as a camelRun webhook tool, or expose it as an MCP server" });
            } else if (mcp.apiGateway) {
              report.cannotMove.push({ resource, what: "API Gateway target", reason: "Register the API Gateway stage as webhook tools or an MCP server" });
            } else if (http) {
              report.cannotMove.push({ resource, what: "HTTP target", reason: "Runtime/passthrough targets point at AWS-hosted agents" });
            } else {
              report.cannotMove.push({ resource, what: "target", reason: "Unrecognized target type" });
            }
          }
        } catch (err) {
          fail(`gateway ${gwId}`, err);
        }
      }
    } catch (err) {
      fail("ListGateways", err);
    }
  }
  const mcpSpecs = gatewayServers.map((s) => ({ name: s.name, url: s.url }));
  const definitionSlugs: string[] = [];

  const writeDefinition = async (slug: string, config: Record<string, unknown>, from: string, instructionsFrom: string) => {
    if (!opts.dryRun) await camel(ctx, "PUT", `/v2/definitions/${encodeURIComponent(slug)}`, config);
    definitionSlugs.push(slug);
    report.created.definitions.push({
      slug, from, model: config.model as string | undefined, instructionsFrom,
      mcpServers: ((config.mcpServers as Array<{ name: string }> | undefined) ?? []).map((m) => m.name),
    });
  };

  // ---- runtimes ----
  if (opts.include.runtimes !== false) {
    try {
      const runtimes = await paginate(aws, opts.limits, report, "ListAgentRuntimes", (t, maxBytes) => aws.call("control", "POST", "/runtimes/", { maxBytes, query: { maxResults: "100", nextToken: t } }), "agentRuntimes");
      for (const rs of runtimes) {
        const id = String(rs.agentRuntimeId);
        if (!selected(opts.include.runtimes, id, String(rs.agentRuntimeName))) continue;
        try {
          const rt = await aws.call("control", "GET", `/runtimes/${encodeURIComponent(id)}/`);
          accountFrom(rt.agentRuntimeArn);
          const name = String(rt.agentRuntimeName ?? id);
          const resource = `runtime/${name}`;
          const env = inferFromEnv(rt.environmentVariables as Record<string, string> | undefined);
          const artifact = (rt.agentRuntimeArtifact ?? {}) as JsonObject;
          const container = (artifact.containerConfiguration as JsonObject | undefined)?.containerUri;
          const code = artifact.codeConfiguration as JsonObject | undefined;
          report.cannotMove.push({
            resource, what: container ? `container image ${container}` : code ? `code package (${String(code.runtime)}, entry ${JSON.stringify(code.entryPoint)})` : "agent code",
            reason: "camelRun does not run customer containers. Rebuild the agent's logic as this definition's instructions plus tools (MCP servers or webhook tools); see docs/guides/migrate-from-bedrock-agentcore.md",
          });
          const protocol = String(((rt.protocolConfiguration ?? {}) as JsonObject).serverProtocol ?? "HTTP");
          if (protocol !== "HTTP") report.cannotMove.push({ resource, what: `${protocol} server protocol`, reason: protocol === "MCP" ? "The runtime is an MCP server: host it yourself and add it to an agent's mcpServers" : "camelRun agents speak the /v2 API, not A2A/AG-UI" });
          if (rt.authorizerConfiguration) report.manualSteps.push(`${resource}: inbound JWT authorizer (${JSON.stringify(((rt.authorizerConfiguration as JsonObject).customJWTAuthorizer as JsonObject | undefined)?.discoveryUrl ?? "custom")}) does not move. Callers use camelRun API keys, agent tokens or OAuth; pass your end user's id as \`actor\`.`);
          if (rt.networkConfiguration && ((rt.networkConfiguration as JsonObject).networkMode === "VPC")) report.cannotMove.push({ resource, what: "VPC network mode", reason: "camelRun agents run on the public internet; tools inside your VPC must be exposed (MCP over HTTPS) to be reachable" });
          if (env.otherNames.length) report.manualSteps.push(`${resource}: environment variables not copied (values withheld; may hold secrets): ${env.otherNames.join(", ")}. Store keys as camelRun provider keys (PUT /v2/providers/:provider) or MCP headers.`);
          const model = modelFor(opts, env.model, report, resource);
          const config: Record<string, unknown> = {
            instructions: instructionsFor(opts, env.instructions, `You are the ${name} agent, migrated from AWS Bedrock AgentCore runtime ${id}. Replace these instructions with your agent's system prompt.`, resource),
          };
          if (model) config.model = model;
          if (mcpSpecs.length) config.mcpServers = mcpSpecs;
          if (!env.instructions) report.manualSteps.push(`${resource}: no SYSTEM_PROMPT-style env var; set the definition's instructions to your agent's prompt.`);
          await writeDefinition(definitionSlug("runtime", name), config, `runtime ${id}`, env.instructions ? "environment" : "placeholder");
        } catch (err) {
          fail(`runtime ${id}`, err);
        }
      }
    } catch (err) {
      fail("ListAgentRuntimes", err);
    }
  }

  // ---- harnesses (AgentCore's managed agent loop: the closest thing to a camelRun definition) ----
  if (opts.include.harnesses !== false) {
    try {
      const list = await paginate(aws, opts.limits, report, "ListHarnesses", (t, maxBytes) => aws.call("control", "GET", "/harnesses", { maxBytes, query: { maxResults: "100", nextToken: t } }), "harnesses");
      for (const hs of list) {
        const id = String(hs.harnessId);
        if (!selected(opts.include.harnesses, id, String(hs.harnessName))) continue;
        try {
          const h = ((await aws.call("control", "GET", `/harnesses/${encodeURIComponent(id)}`)).harness ?? {}) as JsonObject;
          accountFrom(h.arn);
          const name = String(h.harnessName ?? id);
          const resource = `harness/${name}`;
          const modelCfg = (h.model ?? {}) as JsonObject;
          const firstModel = Object.values(modelCfg)[0] as JsonObject | undefined;
          const system = ((h.systemPrompt as JsonObject[] | undefined) ?? []).map((b) => (typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n\n");
          const mcpServers: Array<{ name: string; url: string; headers?: Record<string, string> }> = [];
          const builtins = new Set<string>();
          for (const tool of (h.tools as JsonObject[] | undefined) ?? []) {
            const type = String(tool.type);
            const cfg = (tool.config ?? {}) as JsonObject;
            if (type === "remote_mcp" && cfg.remoteMcp) {
              const r = cfg.remoteMcp as JsonObject;
              const spec: { name: string; url: string; headers?: Record<string, string> } = { name: String(tool.name ?? `mcp${mcpServers.length + 1}`), url: String(r.url) };
              const headers = r.headers as Record<string, string> | undefined;
              if (headers && Object.keys(headers).length) {
                if (opts.copyMcpHeaders) spec.headers = headers;
                else report.manualSteps.push(`${resource}: MCP server ${spec.name} had headers ${Object.keys(headers).join(", ")} (values not copied; pass copyMcpHeaders: true or set them yourself).`);
              }
              if ((r.outboundAuth as JsonObject | undefined)?.awsIam) report.cannotMove.push({ resource, what: `MCP server ${spec.name} with AWS IAM auth`, reason: "camelRun cannot sign MCP calls with your IAM role" });
              mcpServers.push(spec);
            } else if (type === "agentcore_gateway") {
              const arn = String(((cfg.agentCoreGateway ?? {}) as JsonObject).gatewayArn ?? "");
              for (const s of gatewayServers.filter((g) => !arn || g.gatewayArn === arn)) mcpServers.push({ name: s.name, url: s.url });
            } else if (type === "agentcore_browser") builtins.add("browser");
            else if (type === "agentcore_code_interpreter") { builtins.add("bash"); builtins.add("files"); }
            else if (type === "inline_function") report.cannotMove.push({ resource, what: `inline function tool ${String(tool.name)}`, reason: "Recreate it as a camelRun custom tool: a webhook tool (url) or an SDK-attached WebSocket tool" });
          }
          if (Array.isArray(h.skills) && h.skills.length) report.manualSteps.push(`${resource}: ${h.skills.length} harness skills (S3/git/path) were not fetched; upload them with PUT /v2/skills/:slug.`);
          if (h.hooks) report.cannotMove.push({ resource, what: "hooks", reason: "Lambda lifecycle hooks run on AWS; use camelRun tools with requiresApproval, or webhooks" });
          if (h.memory) report.manualSteps.push(`${resource}: harness memory configuration maps to the imported AgentCore memory; point your app at the camelRun Memory facade.`);
          const model = modelFor(opts, firstModel?.modelId as string | undefined, report, resource);
          const config: Record<string, unknown> = {
            instructions: instructionsFor(opts, system || undefined, `You are the ${name} agent, migrated from an AWS Bedrock AgentCore harness.`, resource),
          };
          if (model) config.model = model;
          const merged = [...mcpServers, ...mcpSpecs.filter((g) => !mcpServers.some((m) => m.url === g.url))];
          if (merged.length) config.mcpServers = merged;
          if (builtins.size) config.builtins = [...builtins];
          await writeDefinition(definitionSlug("harness", name), config, `harness ${id}`, system ? "systemPrompt" : "placeholder");
        } catch (err) {
          fail(`harness ${id}`, err);
        }
      }
    } catch (err) {
      fail("ListHarnesses", err);
    }
  }
  for (const s of gatewayServers) report.created.mcpServers.push({ name: s.name, url: s.url, from: s.from, attachedTo: [...definitionSlugs] });
  if (gatewayServers.length && definitionSlugs.length === 0) report.warnings.push("Gateway MCP servers were found but no definitions were imported to attach them to; add them to an agent's mcpServers yourself.");

  // ---- memories ----
  if (opts.include.memories !== false) {
    let sessionDefinition = opts.sessionDefinition;
    if (!sessionDefinition && definitionSlugs.length === 1) sessionDefinition = definitionSlugs[0];
    try {
      const store = agentCoreStub(ctx.env, ctx.tenantId);
      const memories = await paginate(aws, opts.limits, report, "ListMemories", (t, maxBytes) => aws.call("control", "POST", "/memories/", { maxBytes, body: { maxResults: 100, ...(t ? { nextToken: t } : {}) } }), "memories");
      for (const ms of memories) {
        const memoryId = String(ms.id);
        if (!selected(opts.include.memories, memoryId)) continue;
        try {
          const mem = ((await aws.call("control", "GET", `/memories/${encodeURIComponent(memoryId)}/details`, { query: { view: "full" } })).memory ?? {}) as JsonObject;
          accountFrom(mem.arn);
          const name = String(mem.name ?? memoryId.replace(/-[A-Za-z0-9]{10}$/, "")).slice(0, 48);
          const sourceArn = sourceMemoryArn(mem.arn, opts.region, report.source.accountId, memoryId);
          const now = nowMillis();
          const strat = importedStrategies(mem.strategies);
          if (strat.dropped) report.warnings.push(`memory/${name}: ${strat.dropped} strategies were malformed or over camelRun limits and were not copied`);
          const resource: MemoryResource = {
            id: memoryId, arn: sourceArn, name,
            description: typeof mem.description === "string" && mem.description.length <= 4096 ? mem.description : undefined,
            eventExpiryDuration: typeof mem.eventExpiryDuration === "number" && Number.isInteger(mem.eventExpiryDuration) && mem.eventExpiryDuration >= 3 && mem.eventExpiryDuration <= 3650 ? mem.eventExpiryDuration : 90,
            strategies: strat.strategies, status: "ACTIVE", createdAt: now, updatedAt: now, importedFrom: sourceArn,
          };
          // Claim the memory id for this source in one DO call (a dry run only reads). Same id from another account or
          // region, or a memory created in camelRun: never merge two sources.
          const collision = (from: string | null) => new AwsCallError(409, "SourceCollision", `camelRun memory ${memoryId} already exists ${from ? `from ${from}` : "(created in camelRun)"}; not merging ${sourceArn}. Import it into another tenant, or delete the existing memory first.`);
          const replaced = () => new AwsCallError(409, "SourceCollision", `camelRun memory ${memoryId} was deleted or replaced by another source during this import; stopped writing ${sourceArn} into it.`);
          if (opts.dryRun) {
            const existingMem = await store.getMemory(memoryId);
            if (existingMem && existingMem.importedFrom !== sourceArn) throw collision(existingMem.importedFrom ?? null);
          } else {
            const claim = await store.claimImportedMemory({ ...resource, importedFrom: sourceArn });
            if (claim.status === "conflict") throw collision(claim.importedFrom);
          }
          if (mem.encryptionKeyArn) report.warnings.push(`memory/${name}: was encrypted with KMS key ${mem.encryptionKeyArn}; in camelRun it is stored in Cloudflare Durable Object SQLite (encrypted at rest by Cloudflare).`);
          if (resource.strategies.length) report.cannotMove.push({ resource: `memory/${name}`, what: `${resource.strategies.length} managed extraction strategies`, reason: "camelRun does not run AgentCore's LLM extraction; existing records are copied, new ones come from BatchCreateMemoryRecords or camelRun dreaming (MEMORY.md)" });

          // events → facade + session history
          let eventCount = 0;
          let sessionCount = 0;
          const actors = await paginate(aws, opts.limits, report, `ListActors ${name}`, (t, maxBytes) => aws.call("data", "POST", `/memories/${encodeURIComponent(memoryId)}/actors`, { maxBytes, body: { maxResults: 100, ...(t ? { nextToken: t } : {}) } }), "actorSummaries");
          outer: for (const a of actors) {
            const actorId = String(a.actorId);
            const sessions = await paginate(aws, opts.limits, report, `ListSessions ${name}/${actorId}`, (t, maxBytes) => aws.call("data", "POST", `/memories/${encodeURIComponent(memoryId)}/actor/${encodeURIComponent(actorId)}/sessions`, { maxBytes, body: { maxResults: 100, ...(t ? { nextToken: t } : {}) } }), "sessionSummaries");
            for (const s of sessions) {
              if (sessionCount >= opts.limits.sessions) { report.truncated.push(`memory/${name}: sessions capped at ${opts.limits.sessions}`); break outer; }
              sessionCount++;
              const sessionId = String(s.sessionId);
              const raw: JsonObject[] = [];
              const where = `memory/${name}/${actorId}/${sessionId}`;
              const cursors = new Set<string>();
              const startBytes = aws.bytesRead;
              let next: string | undefined;
              for (let page = 0; ; page++) {
                if (page >= opts.limits.pages) { report.truncated.push(`${where}: events stopped after ${opts.limits.pages} pages`); break; }
                const left = SESSION_EVENT_BYTES - (aws.bytesRead - startBytes);
                let res: JsonObject;
                try {
                  res = await aws.call("data", "POST", `/memories/${encodeURIComponent(memoryId)}/actor/${encodeURIComponent(actorId)}/sessions/${encodeURIComponent(sessionId)}`, { body: { includePayloads: true, maxResults: 100, ...(next ? { nextToken: next } : {}) }, maxBytes: left });
                } catch (err) {
                  if (err instanceof AwsCallError && err.type === "BudgetExceeded") { report.truncated.push(`${where}: events stopped after ${SESSION_EVENT_BYTES} bytes`); break; }
                  throw err;
                }
                raw.push(...(((res.events as JsonObject[] | undefined) ?? [])));
                next = typeof res.nextToken === "string" && res.nextToken ? res.nextToken : undefined;
                if (!next) break;
                if (raw.length >= opts.limits.eventsPerSession) { report.truncated.push(`${where}: events capped at ${opts.limits.eventsPerSession}`); break; }
                if (cursors.has(next)) { report.truncated.push(`${where}: AWS repeated a nextToken; stopped after ${page + 1} pages`); break; }
                if (aws.bytesRead - startBytes >= SESSION_EVENT_BYTES) { report.truncated.push(`${where}: events stopped after ${SESSION_EVENT_BYTES} bytes`); break; }
                cursors.add(next);
              }
              let invalidEvents = 0;
              const events: StoredEvent[] = [];
              for (const e of raw.slice(0, opts.limits.eventsPerSession)) {
                try {
                  const ts = e.eventTimestamp === undefined ? nowMillis() : parseTimestamp(e.eventTimestamp, "eventTimestamp");
                  const branch = e.branch as JsonObject | undefined;
                  const ev: StoredEvent = {
                    memoryId, actorId, sessionId,
                    eventId: typeof e.eventId === "string" && /^[0-9]+#[a-fA-F0-9]+$/.test(e.eventId) && e.eventId.length <= 128 ? e.eventId : newEventId(ts),
                    eventTimestamp: ts,
                    payload: (Array.isArray(e.payload) ? e.payload : []) as Json[],
                    ...(branch && typeof branch.name === "string" && branch.name !== "main" && branch.name.length <= 100 ? { branch: { name: branch.name, ...(typeof branch.rootEventId === "string" && branch.rootEventId.length <= 128 ? { rootEventId: branch.rootEventId } : {}) } } : {}),
                  };
                  const md = validateMetadataMap(e.metadata ?? undefined, "metadata", 15, "event");
                  if (md) ev.metadata = md;
                  if (jsonBytes({ payload: ev.payload, metadata: ev.metadata ?? null, branch: ev.branch ?? null }) > LIMITS.eventPayloadBytes) throw new Error("too large");
                  events.push(ev);
                } catch {
                  invalidEvents++;
                }
              }
              events.sort((x, y) => x.eventTimestamp - y.eventTimestamp);
              if (invalidEvents) report.warnings.push(`${where}: ${invalidEvents} events had invalid metadata or were over ${LIMITS.eventPayloadBytes} bytes and were skipped`);
              if (!opts.dryRun && events.length) {
                const put = await store.putEvents(events, sourceArn);
                if (put.conflict) throw replaced();
                if (put.skipped) report.warnings.push(`memory/${name}: ${put.skipped} events in ${actorId}/${sessionId} were over a camelRun limit and skipped`);
              }
              eventCount += events.length;

              if (!opts.sessions) continue;
              const history = eventsToHistory(events.filter((e) => !e.branch));
              if (history.length === 0) continue;
              const key = await sessionAgentKey(sourceArn, name, actorId, sessionId);
              const entry: ImportReport["created"]["sessions"][number] = { key, memoryId, actorId, sessionId, messages: history.length };
              if (!sessionDefinition) {
                report.created.sessions.push(entry);
                continue;
              }
              if (!opts.dryRun) {
                try {
                  const agent = await camel(ctx, "PUT", `/v2/agents/${encodeURIComponent(key)}`, { definition: sessionDefinition });
                  entry.agentId = String(agent.json.id);
                  const imp = await camel(ctx, "POST", `/v2/agents/${encodeURIComponent(entry.agentId)}/import-history`, { messages: history, append: false });
                  entry.alreadyImported = imp.json.alreadyImported === true;
                } catch (err) {
                  fail(`session ${actorId}/${sessionId}`, err);
                  continue;
                }
              }
              report.created.sessions.push(entry);
            }
          }
          if (opts.sessions && !sessionDefinition && report.created.sessions.some((s) => s.memoryId === memoryId)) {
            report.manualSteps.push(`memory/${name}: sessions were found but not turned into agents because no definition was chosen. Re-run with sessionDefinition set to the definition that should own them.`);
          }

          // long-term records
          const prefixes = new Set<string>();
          for (const st of resource.strategies) for (const ns of ((st.namespaces as string[] | undefined) ?? [])) prefixes.add(ns.split("{")[0] || "/");
          if (prefixes.size === 0) prefixes.add("/");
          // Pages are consumed one at a time: before each call the record limit and the remaining byte budget are
          // checked, and the call itself may read only what is left of the budget.
          const seen = new Map<string, StoredRecord>();
          let invalidRecords = 0;
          let recordBytes = 0;
          let stopped: string | null = null;
          byPrefix: for (const prefix of prefixes) {
            const label = `ListMemoryRecords ${name} ${prefix}`;
            const cursors = new Set<string>();
            let next: string | undefined;
            for (let page = 0; ; page++) {
              if (seen.size >= opts.limits.records) { stopped = `records capped at ${opts.limits.records}`; break byPrefix; }
              const left = MEMORY_RECORD_BYTES - recordBytes;
              if (left <= 0) { stopped = `records stopped after ${MEMORY_RECORD_BYTES} bytes`; break byPrefix; }
              if (page >= opts.limits.pages) { report.truncated.push(`${label}: stopped after ${opts.limits.pages} pages`); break; }
              const before = aws.bytesRead;
              let res: JsonObject;
              try {
                res = await aws.call("data", "POST", `/memories/${encodeURIComponent(memoryId)}/memoryRecords`, { body: { namespacePath: prefix, maxResults: 100, ...(next ? { nextToken: next } : {}) }, maxBytes: left });
              } catch (err) {
                if (err instanceof AwsCallError && err.type === "BudgetExceeded") { stopped = `records stopped after ${MEMORY_RECORD_BYTES} bytes`; break byPrefix; }
                throw err;
              }
              recordBytes += aws.bytesRead - before;
              for (const r of (res.memoryRecordSummaries as JsonObject[] | undefined) ?? []) {
                if (seen.size >= opts.limits.records) { stopped = `records capped at ${opts.limits.records}`; break byPrefix; }
                const text = String(((r.content ?? {}) as JsonObject).text ?? "");
                if (!r.memoryRecordId || !text) continue;
                try {
                  const id = String(r.memoryRecordId);
                  const ns = Array.isArray(r.namespaces) && typeof r.namespaces[0] === "string" ? r.namespaces[0] : "/";
                  if (!/^mem-[a-zA-Z0-9_-]{36,46}$/.test(id) || ns.length > 1024 || !NAMESPACE_RE.test(ns)) throw new Error("invalid");
                  const createdAt = r.createdAt === undefined ? nowMillis() : parseTimestamp(r.createdAt, "createdAt");
                  const metadata = validateMetadataMap(r.metadata ?? undefined, "metadata", 20, "record");
                  seen.set(id, {
                    memoryRecordId: id, memoryStrategyId: String(r.memoryStrategyId ?? "imported").slice(0, 100),
                    namespaces: [ns], content: { text: text.slice(0, 16_000) },
                    createdAt, ...(r.timestamp !== undefined ? { timestamp: parseTimestamp(r.timestamp, "timestamp") } : {}),
                    ...(metadata ? { metadata } : {}),
                  });
                } catch {
                  invalidRecords++;
                }
              }
              next = typeof res.nextToken === "string" && res.nextToken ? res.nextToken : undefined;
              if (!next) break;
              if (cursors.has(next)) { report.truncated.push(`${label}: AWS repeated a nextToken; stopped after ${page + 1} pages`); break; }
              cursors.add(next);
            }
          }
          if (stopped) report.truncated.push(`memory/${name}: ${stopped}`);
          if (invalidRecords) report.warnings.push(`memory/${name}: ${invalidRecords} records had invalid ids, namespaces or metadata and were skipped`);
          const records = [...seen.values()];
          if (!opts.dryRun && records.length) {
            for (let i = 0; i < records.length; i += 100) {
              const put = await store.putRecords(memoryId, records.slice(i, i + 100), "create", sourceArn);
              if (!put || put.conflict) throw replaced();
            }
          }
          if (records.length) {
            const skillSlug = await memorySkillSlug(sourceArn, name);
            const skill = recordsToSkill({ id: memoryId, name }, records);
            if (!opts.dryRun) await camel(ctx, "PUT", `/v2/skills/${skillSlug}`, { markdown: skill.markdown, files: skill.files });
            report.created.skills.push({ slug: skillSlug, memoryId, records: skill.included });
            if (skill.included < records.length) report.truncated.push(`skill ${skillSlug}: ${records.length - skill.included} records over the 512 KiB skill cap (all are in the Memory facade)`);
            report.manualSteps.push(`memory/${name}: records are in skill ${skillSlug}, not attached to any agent because records of different end users share it. Attach it (skills: ["${skillSlug}"]) only to agents that may see all of them, or query per user with RetrieveMemoryRecords.`);
          }
          report.created.memories.push({ memoryId, name, events: eventCount, records: records.length, strategies: resource.strategies.length });
        } catch (err) {
          fail(`memory ${memoryId}`, err);
        }
      }
    } catch (err) {
      fail("ListMemories", err);
    }
  }

  report.cannotMove.push({ resource: "identity", what: "credential providers and workload identities", reason: "AgentCore Identity does not export OAuth client secrets or API keys (only Secrets Manager ARNs). Re-enter them as camelRun provider keys, MCP headers, or MCP OAuth; camelRun signs calls to MCP servers configured with auth: { type: \"runtime\" } with its own tool identity (GET /v2/.well-known/jwks.json); webhook tools are not signed, so give them a secret in their headers" });
  report.cannotMove.push({ resource: "runtime sessions", what: "microVM state", reason: "AgentCore runtime sessions are ephemeral and have no history API; conversation history moves only from Memory" });
  report.cannotMove.push({ resource: "observability", what: "CloudWatch traces and logs", reason: "Not read by the importer; camelRun keeps run events and usage per agent" });
  return report;
}

export const readImportBodyEffect = Effect.fn("AgentCore.readImportBody")(function*(req: Request) {
  const text = yield* readTextLimitedEffect(req, MAX_BODY).pipe(Effect.mapError((err) =>
    err instanceof BodyTooLargeError
      ? new AwsError(413, "PayloadTooLargeException", `Body over ${MAX_BODY} bytes`)
      : compatFailure(err),
  ));
  return yield* Schema.decodeUnknownEffect(JsonText)(text).pipe(
    Effect.mapError(() => validation("Body must be JSON", "CannotParse")),
  );
});

export function readImportBody(req: Request): Promise<unknown> {
  return Effect.runPromise(readImportBodyEffect(req));
}
