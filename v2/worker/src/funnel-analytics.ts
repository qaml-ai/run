// New-account funnel points (camelrun_runs_prod): signup, signup refusal, onboarding, OAuth token issuance and hosted MCP
// messages. Counts, IDs, codes and our own method and tool names only: never an email, a token, a prompt or arguments.
import * as z from "zod";
import {
  MAX_ONBOARDING_EVENTS, ONBOARDING_FLOW, ONBOARDING_OPTION, ONBOARDING_TARGET, ONBOARDING_TYPES, ONBOARDING_VISIT,
} from "../../shared/onboarding-events.ts";
import { recordCamelRunAnalytics, type AnalyticsTarget } from "./analytics.ts";
import { lazy } from "./lib/lazy.ts";
import { apiError } from "./lib/reliable.ts";
import { isSensitiveMcpTool, SENSITIVE_MCP_TOOLS } from "./lib/sensitive-mcp.ts";
import { ApiError, type AuthContext } from "./types.ts";

export type SignupProvider = "google" | "github" | "email";

/** The starter-credit outcome of a new account: `v1_excluded` (a matching excluded v1 account) or the email's claim. */
export type SignupCreditOutcome = "starter_credit" | "no_starter_credit" | "v1_excluded";

/** A new self-serve account: agentId `signup:<provider>`, errorCode the credit outcome, definitionSlug the ref slug. */
export function recordAccountSignedUp(
  env: AnalyticsTarget,
  input: { tenantId: string; provider: SignupProvider; credit: SignupCreditOutcome; ref?: string | null },
): void {
  recordCamelRunAnalytics(env, {
    event: "account_signed_up",
    tenantId: input.tenantId,
    agentId: `signup:${input.provider}`,
    errorCode: input.credit,
    // normalizeSignupSource already restricts ref to a short slug.
    definitionSlug: input.ref ?? "",
  });
}

/** Team joins use the account id, sign-in method and a 0/1 new-account count. */
export function recordTeamMemberJoined(env: AnalyticsTarget,
  input: { tenantId: string; accountId: string; newAccount: boolean; method: string }) {
  recordCamelRunAnalytics(env, { event: "team_member_joined", tenantId: input.tenantId, agentId: input.accountId,
    model: input.method, itemCount: Number(input.newAccount) });
}

function ageSinceSignup(at: number, createdAt?: number | null): number {
  return createdAt != null && Number.isFinite(createdAt) ? Math.max(0, at - createdAt) : -1;
}

export function recordFirstApiKeyRunAnalytics(
  env: AnalyticsTarget,
  input: { tenantId: string; credential: "api_key" | "agent_token"; at: number; createdAt?: number | null },
): void {
  recordCamelRunAnalytics(env, {
    event: "first_api_key_run",
    tenantId: input.tenantId,
    agentId: `credential:${input.credential}`,
    durationMs: ageSinceSignup(input.at, input.createdAt),
  });
}

const onboardingEvent = lazy(() => z.object({
  flow: z.string().regex(ONBOARDING_FLOW),
  type: z.enum(ONBOARDING_TYPES),
  target: z.string().regex(ONBOARDING_TARGET),
  option: z.string().regex(ONBOARDING_OPTION).optional(),
  value: z.number().finite().optional(),
  progress: z.int().min(-1).max(100).optional(),
  ms: z.number().finite().optional(),
}).refine(event => event.type !== "text" || event.option === undefined, { path: ["option"] }));

/** Validate the whole batch before writing any points. Never echo a rejected value in an error. */
export function parseOnboardingEvents({ visit, events }: Record<string, unknown>) {
  if (typeof visit !== "string" || !ONBOARDING_VISIT.test(visit)) throw apiError("invalid_request", "Invalid visit");
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_ONBOARDING_EVENTS) {
    throw apiError("invalid_request", `events must contain 1 to ${MAX_ONBOARDING_EVENTS} entries`);
  }
  return {
    visit,
    events: events.map((event, i) => {
      const parsed = onboardingEvent().safeParse(event);
      if (!parsed.success) {
        const field = parsed.error.issues[0].path[0];
        throw apiError("invalid_request", `Invalid events[${i}]${field ? "." + String(field) : ""}`);
      }
      return parsed.data;
    }),
  };
}

export function recordOnboardingEvents(
  env: AnalyticsTarget,
  auth: Pick<AuthContext, "tenantId" | "accountId">,
  { visit, events }: ReturnType<typeof parseOnboardingEvents>,
  createdAt?: number,
): void {
  const durationMs = ageSinceSignup(Date.now(), createdAt);
  for (const [index, { flow, type, target, option, value = 0, ms = 0, progress = -1 }] of events.entries()) {
    recordCamelRunAnalytics(env, {
      event: "onboarding_event",
      tenantId: auth.tenantId,
      agentId: auth.accountId ?? "",
      runId: visit,
      status: type,
      model: target,
      errorCode: option ?? "",
      definitionSlug: flow,
      durationMs,
      // A batch shares visit, event and millisecond: the pipeline fallback's dedupe key needs one per event.
      eventId: `${visit}:${Math.round(ms)}:${index}`,
      phaseMs: [Math.round(Math.min(1_000_000, Math.max(0, value))), Math.min(7 * 86_400_000, Math.max(0, ms)), progress],
    });
  }
}

/** A console signup refused before an account existed: no tenant, the API error's code and HTTP status. */
export function recordSignupRefused(env: AnalyticsTarget, provider: SignupProvider, error: unknown): void {
  const status = error instanceof ApiError ? error.status : 500;
  recordCamelRunAnalytics(env, {
    event: "signup_refused",
    tenantId: "",
    agentId: `signup:${provider}`,
    status: `${status}`,
    errorCode: error instanceof ApiError ? error.code : "internal_error",
    httpStatus: status,
  });
}

/** Tokens issued at /oauth/token: agentId `mcp_client:<kind>`, runId the grant, errorCode the grant_type. */
export function recordOAuthTokenIssued(
  env: AnalyticsTarget,
  input: { tenantId: string; grantId: string; clientKind: string; grantType: "authorization_code" | "refresh_token" },
): void {
  recordCamelRunAnalytics(env, {
    event: "oauth_token_issued",
    tenantId: input.tenantId,
    agentId: `mcp_client:${input.clientKind}`,
    runId: input.grantId,
    errorCode: input.grantType,
  });
}

const MCP_METHODS = new Set([
  "initialize", "notifications/initialized", "ping", "tools/list", "tools/call", "resources/list",
  "resources/templates/list", "resources/read", "prompts/list", "prompts/get", "logging/setLevel",
  "completion/complete", "notifications/cancelled",
]);
/** Our tool names are lowercase snake case; anything else a client sends is recorded as `other`. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
/** At most this many points for one HTTP request (a JSON-RPC batch). */
const MAX_MESSAGES = 20;

export type McpCredential = "oauth" | "api_key" | "agent_token" | "bearer" | "none";

/** What a request presented, before or without authentication: `bearer` is a bearer of no known kind. */
export function mcpCredentialOf(request: Request, oauthPrefix: string): McpCredential {
  const header = request.headers.get("authorization") ?? "";
  const bearer = header.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!bearer) return "none";
  return bearer.startsWith(oauthPrefix) ? "oauth" : "bearer";
}

function methodOf(message: Record<string, any> | undefined): string {
  if (!message) return "";
  if (typeof message.method !== "string") return "response";
  return MCP_METHODS.has(message.method) ? message.method : "other";
}

/**
 * What an answer said went wrong, for errorSummary: per JSON-RPC id, and for the whole request (an HTTP error, or a
 * JSON-RPC error with `id: null` such as the MCP SDK's 400s). `<code> <message>`: the JSON-RPC code and the SDK's
 * own sentence (`-32000 Bad Request: Unsupported protocol version: …`), the OAuth error (`invalid_token The token
 * is invalid, expired or revoked`), or for a tool that answered `isError` only `tool:<camelRun code>`, never its text.
 */
export interface McpAnswerDetails {
  all: string;
  byId: Map<string, string>;
}

const TOOL_ERROR_CODE = /^\d{3} \(([a-z0-9_]{1,48})\):/;

function detailOf(answer: Record<string, any>, isSensitiveCall = false): string {
  const err = answer?.error;
  if (err && typeof err === "object" && (typeof err.code === "number" || typeof err.code === "string")) {
    return isSensitiveCall
      ? `rpc:${err.code}`
      : `${err.code} ${typeof err.message === "string" ? err.message : ""}`.trim();
  }
  if (typeof err === "string") {
    return isSensitiveCall
      ? `${err}`
      : `${err} ${typeof answer.error_description === "string" ? answer.error_description : ""}`.trim();
  }
  if (answer?.result?.isError === true) {
    const text = Array.isArray(answer.result.content)
      ? answer.result.content.find((c: { type?: string }) => c?.type === "text")?.text
      : undefined;
    const code = typeof text === "string" ? TOOL_ERROR_CODE.exec(text)?.[1] : undefined;
    // Only the code: a tool error's message can repeat what the caller sent.
    return code ? `tool:${code}` : "tool:error";
  }
  return "";
}

/** The details of a JSON answer body (`null` when it was a stream or empty). */
export function mcpAnswerDetails(
  status: number,
  body: string | null,
  sensitiveIds?: ReadonlySet<string>,
  hasAnySensitiveCall = false,
): McpAnswerDetails {
  const details: McpAnswerDetails = { all: "", byId: new Map() };
  let parsed: unknown = undefined;
  if (body) {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
  }
  const answers = (Array.isArray(parsed) ? parsed : parsed !== undefined ? [parsed] : []) as Array<Record<string, any>>;
  for (const answer of answers) {
    const id = answer?.id;
    const isSensitive =
      id !== null && id !== undefined
        ? Boolean(sensitiveIds?.has(String(id)))
        : hasAnySensitiveCall;
    const detail = detailOf(answer, isSensitive);
    if (!detail) continue;
    if (id === null || id === undefined) details.all ||= detail;
    else details.byId.set(String(id), detail);
  }
  if (!details.all && status >= 400) details.all = `http_${status}`;
  return details;
}

/** Printable ASCII only, so a header cannot put anything else into a label. */
const printable = (value: string, max: number) => value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, max);

/** The `MCP-Protocol-Version` header, else `init:<version>` an `initialize` asked for, else "". */
export function mcpProtocolVersionOf(request: Request, messages: Array<Record<string, any>>): string {
  const header = request.headers.get("mcp-protocol-version");
  if (header) return printable(header, 32);
  const requested = messages.find((m) => m?.method === "initialize")?.params?.protocolVersion;
  return typeof requested === "string" ? `init:${printable(requested, 27)}` : "";
}

/**
 * One `mcp_request` point per JSON-RPC message (one with an empty method when the request had none, e.g. it failed
 * authentication): tenantId ("" when unauthenticated), agentId `mcp:tenant` or `mcp:agent`, runId the method, model
 * the tool of a tools/call, status and double12 the HTTP status, errorCode the credential, definitionSlug the OAuth
 * client kind (chatgpt, codex, claude, other) or "", errorSummary what went wrong for that message
 * (`McpAnswerDetails`, "" when nothing did), blob10 the protocol version (`mcpProtocolVersionOf`).
 */
export function recordMcpRequest(
  env: AnalyticsTarget,
  input: {
    tenantId: string;
    surface: "tenant" | "agent";
    credential: McpCredential;
    clientKind?: string;
    messages: Array<Record<string, any>>;
    status: number;
    details?: McpAnswerDetails;
    protocolVersion?: string;
  },
): void {
  const messages: Array<Record<string, any> | undefined> = input.messages.length ? input.messages.slice(0, MAX_MESSAGES) : [undefined];
  for (const message of messages) {
    const method = methodOf(message);
    const name = method === "tools/call" ? message?.params?.name : undefined;
    const id = message?.id;
    const detail = (id !== undefined && id !== null ? input.details?.byId.get(String(id)) : undefined) ?? input.details?.all ?? "";
    recordCamelRunAnalytics(env, {
      event: "mcp_request",
      tenantId: input.tenantId,
      agentId: `mcp:${input.surface}`,
      runId: method,
      model: method === "tools/call" ? (typeof name === "string" && TOOL_NAME.test(name) ? name : "other") : "",
      status: `${input.status}`,
      errorCode: input.credential,
      errorSummary: detail,
      definitionSlug: input.clientKind ?? "",
      protocolVersion: input.protocolVersion ?? "",
      httpStatus: input.status,
    });
  }
}

/**
 * Records the request's points once its answer is known. A JSON answer's body is read from a clone after the
 * response is returned (`waitUntil`), so analytics never delays or changes it; a stream's body is never read.
 */
export function recordMcpAnswer(
  env: AnalyticsTarget,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  request: Request,
  response: Response,
  input: Omit<Parameters<typeof recordMcpRequest>[1], "status" | "details" | "protocolVersion"> & {
    sensitiveTools?: ReadonlySet<string>;
  },
): void {
  try {
    const { sensitiveTools: customSensitive, ...restInput } = input;
    const sensitiveSet = customSensitive ?? SENSITIVE_MCP_TOOLS;
    const sensitiveIds = new Set<string>();
    let hasAnySensitiveCall = false;
    for (const message of input.messages) {
      if (
        message?.method === "tools/call" &&
        typeof message?.params?.name === "string" &&
        isSensitiveMcpTool(message.params.name, sensitiveSet)
      ) {
        hasAnySensitiveCall = true;
        if (message.id !== undefined && message.id !== null) sensitiveIds.add(String(message.id));
      }
    }
    const base = { ...restInput, status: response.status, protocolVersion: mcpProtocolVersionOf(request, input.messages) };
    const json = response.body !== null && (response.headers.get("content-type") ?? "").includes("application/json");
    if (json && ctx) {
      const copy = response.clone();
      ctx.waitUntil(
        copy.text().then(
          (body) =>
            recordMcpRequest(env, {
              ...base,
              details: mcpAnswerDetails(response.status, body, sensitiveIds, hasAnySensitiveCall),
            }),
          () => recordMcpRequest(env, { ...base, details: mcpAnswerDetails(response.status, null, sensitiveIds, hasAnySensitiveCall) }),
        ),
      );
      return;
    }
    recordMcpRequest(env, { ...base, details: mcpAnswerDetails(response.status, null, sensitiveIds, hasAnySensitiveCall) });
  } catch {
    // Analytics never affects the response.
  }
}
