// New-account funnel points (camelrun_runs_prod): signup, signup refusal, OAuth token issuance and hosted MCP
// messages. Counts, IDs, codes and our own method and tool names only: never an email, a token, a prompt or arguments.
import { recordCamelRunAnalytics, type AnalyticsTarget } from "./analytics.ts";
import { ApiError } from "./types.ts";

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
  "resources/templates/list", "prompts/list", "logging/setLevel", "notifications/cancelled",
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
 * One `mcp_request` point per JSON-RPC message (one with an empty method when the request had none, e.g. it failed
 * authentication): tenantId ("" when unauthenticated), agentId `mcp:tenant` or `mcp:agent`, runId the method, model
 * the tool of a tools/call, status and double12 the HTTP status, errorCode the credential, definitionSlug the OAuth
 * client kind (chatgpt, codex, claude, other) or "".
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
  },
): void {
  const messages: Array<Record<string, any> | undefined> = input.messages.length ? input.messages.slice(0, MAX_MESSAGES) : [undefined];
  for (const message of messages) {
    const method = methodOf(message);
    const name = method === "tools/call" ? message?.params?.name : undefined;
    recordCamelRunAnalytics(env, {
      event: "mcp_request",
      tenantId: input.tenantId,
      agentId: `mcp:${input.surface}`,
      runId: method,
      model: method === "tools/call" ? (typeof name === "string" && TOOL_NAME.test(name) ? name : "other") : "",
      status: `${input.status}`,
      errorCode: input.credential,
      definitionSlug: input.clientKind ?? "",
      httpStatus: input.status,
    });
  }
}
