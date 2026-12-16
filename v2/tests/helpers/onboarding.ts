/**
 * The onboarding stack: the production Worker in workerd (wrangler `unstable_startWorker`) behind the real ingress,
 * with production's signup protections on and only the outside world faked. Shared by `tests/onboarding-*.test.ts`,
 * the group AGENTS.md names as must-pass for auth, OAuth, MCP, signup, billing and spend-limit changes.
 *
 * Faked, each by one local HTTP server or the Worker's outbound hook:
 * - Google (OIDC: discovery, authorize, token with an RS256 id_token, JWKS) and GitHub (authorize, token, user, emails).
 *   The "user" picks an identity with `idp.signInAs(...)`; the fake authorize endpoint then redirects back with a code.
 * - Azure OpenAI Luna (the production default model, `azure/gpt-6-luna`): a Responses stream that echoes the prompt
 *   and reports token usage, so a brand-new tenant's first run is billed against its real starter credit.
 * - Cloudflare Turnstile siteverify (through the Worker's outbound service): `turnstile.pass` is the browser's token.
 * - A tenant's own provider keys (BYOK): an OpenRouter-style Chat Completions stream under `byok.openrouterBaseUrl`
 *   and an Anthropic Messages stream under `byok.anthropicBaseUrl`, for accounts that add those as `baseUrl`.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { unstable_startWorker } from "wrangler";
import ingressWorker from "../../ingress/index.ts";
import { CAMELAI_HOSTS } from "./public-hosts.ts";

export const ORIGIN = "https://run.camelai.com";
export const AGENTS_ORIGIN = "https://agents.camelai.dev";
export const MCP_ACCEPT = "application/json, text/event-stream";
export const TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
/** The token the Turnstile widget gives the sign-up form; the sign-in form's widget reports action "signin". */
export const TURNSTILE_PASS = "turnstile-pass-token";
export const TURNSTILE_PASS_SIGNIN = "turnstile-pass-token-signin";
export const TURNSTILE_PASS_RESET = "turnstile-pass-token-reset";

// The ingress forwards request bodies as streams, which workerd accepts and Node's Request only with
// `duplex: "half"`. The ingress runs in this process, so give Node's Request workerd's behaviour.
const NodeRequest = globalThis.Request;
globalThis.Request = class extends NodeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const streamed = init?.body && typeof init.body === "object" && "getReader" in init.body;
    super(input, streamed && !("duplex" in init!) ? ({ ...init, duplex: "half" } as RequestInit) : init);
  }
} as typeof Request;
const ADMIN_SECRET = "onboarding-admin-secret";
const VAULT_SECRET = "onboarding-vault-secret-32-bytes-minimum!";
const CONSOLE_SESSION_SECRET = "onboarding-console-session-secret";
const GOOGLE_CLIENT_ID = "onboarding-google.apps.googleusercontent.com";
const GITHUB_CLIENT_ID = "onboarding-github-client";

/** The redirect URIs real MCP clients register (RFC 7591), by client. */
export const MCP_CLIENTS = {
  codex: { client_name: "Codex", redirect_uris: ["http://127.0.0.1:51234/callback"] },
  chatgpt: { client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] },
  claude: { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
  claudeCode: { client_name: "Claude Code (camelrun)", redirect_uris: ["http://localhost:47321/callback"] },
} as const;

export interface IdpIdentity {
  provider: "google" | "github";
  /** Google `sub` or GitHub numeric id. */
  id: string;
  email: string;
  name?: string;
  emailVerified?: boolean;
  verifiedSecondaryEmails?: string[];
}

export interface Stack {
  /** A request to the public ingress (`https://run.camelai.com` unless `origin` is given). */
  ingress(path: string, init?: RequestInit & { origin?: string; ip?: string }): Promise<Response>;
  /** A request straight to the Worker with the admin key, for setup and inspection only. */
  admin(path: string, init?: { method?: string; body?: unknown }): Promise<Response>;
  /** A bearer request to the public API through the ingress. */
  api(token: string, path: string, init?: { method?: string; body?: unknown; origin?: string }): Promise<Response>;
  idp: {
    signInAs(identity: IdpIdentity): void;
    /** Google authorize requests seen (state, nonce, redirect_uri). */
    googleAuthorizations: number;
  };
  turnstile: { calls: number; failNext: boolean };
  luna: { calls: number; failWith: number | null; onRequest?: (body: string) => void | Promise<void> };
  /** Fake upstreams for a tenant's own provider keys; `calls` counts each one's model requests. */
  byok: { openrouterBaseUrl: string; anthropicBaseUrl: string; calls: { openrouter: number; anthropic: number } };
  /** Outbound requests the Worker made to hosts the stack does not fake. Each test asserts this stays empty. */
  unexpectedOutbound: string[];
  /** With `freebuff: true`: the conversion bodies the Worker posted to Freebuff. */
  freebuffPosts: Array<Record<string, unknown>>;
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function cookieJar() {
  const jar = new Map<string, string>();
  return {
    take(res: Response) {
      for (const raw of res.headers.getSetCookie()) {
        const [pair, ...attrs] = raw.split(";");
        const eq = pair!.indexOf("=");
        const name = pair!.slice(0, eq).trim();
        const value = pair!.slice(eq + 1).trim();
        const maxAge = attrs.map((a) => a.trim().toLowerCase()).find((a) => a.startsWith("max-age="));
        if (value === "" || maxAge === "max-age=0") jar.delete(name);
        else jar.set(name, value);
      }
      return res;
    },
    header(): string {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    get(name: string) {
      return jar.get(name);
    },
    clear() {
      jar.clear();
    },
  };
}
export type CookieJar = ReturnType<typeof cookieJar>;

export function teamBrowser(stack: Stack, jar = cookieJar()) {
  const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => jar.take(await stack.ingress(path, {
    method, headers: { Cookie: jar.header(), Origin: ORIGIN, "X-Agent-Runtime-Console": "1", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const password = (action: "password" | "signup", email: string, extra: Record<string, unknown> = {}) =>
    call(`/console/auth/${action}`, { email, password: "onboarding-test-password",
      turnstileToken: action === "signup" ? TURNSTILE_PASS : TURNSTILE_PASS_SIGNIN, ...extra });
  const invite = async (email: string, role = "member") => {
    const res = await call("/console/v2/team/invites", { emails: [email], role });
    assert.equal(res.status, 200);
    const row = (await res.json() as { invites: { id: string; url: string }[] }).invites[0]!;
    return { id: row.id, token: new URL(row.url).pathname.split("/").pop()! };
  };
  return { jar, call, password, invite };
}

export async function registerConsentRequest(stack: Stack) {
  const res = await stack.ingress("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(MCP_CLIENTS.codex),
  });
  assert.equal(res.status, 201);
  const { client_id } = await res.json<{ client_id: string }>();
  return "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id,
    redirect_uri: MCP_CLIENTS.codex.redirect_uris[0], code_challenge: pkce().challenge,
    code_challenge_method: "S256", resource: ORIGIN + "/mcp", state: "teams" });
}

function parseSse(raw: string): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // comments and keep-alives
    }
  }
  return out;
}

/** The JSON-RPC response in an MCP Streamable HTTP reply (JSON or SSE). */
export async function readMcp(res: Response): Promise<Record<string, any>> {
  const ct = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  const messages = ct.includes("text/event-stream") ? parseSse(raw) : [].concat(raw ? JSON.parse(raw) : []);
  const reply = (messages as Array<Record<string, any>>).find((m) => "result" in m || "error" in m);
  assert.ok(reply, `no JSON-RPC reply in ${res.status} ${raw.slice(0, 500)}`);
  return reply;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function lunaStream(text: string): string {
  const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return (
    ev("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_onb", role: "assistant", status: "in_progress", content: [] } }) +
    ev("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }) +
    ev("response.output_item.done", { output_index: 0, item: { type: "message", id: "msg_onb", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } }) +
    ev("response.completed", { response: { id: "resp_onb", status: "completed", usage: { input_tokens: 400, output_tokens: 40, total_tokens: 440 } } })
  );
}

function chatCompletionsStream(model: string, text: string): string {
  const chunk = (data: Record<string, unknown>) => `data: ${JSON.stringify({ id: "chatcmpl-onb", object: "chat.completion.chunk", created: 0, model, ...data })}\n\n`;
  return (
    chunk({ choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 300, completion_tokens: 30, total_tokens: 330 } }) +
    "data: [DONE]\n\n"
  );
}

function anthropicStream(text: string): string {
  const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return (
    ev("message_start", { message: { id: "msg_onb_byok", type: "message", role: "assistant", content: [], model: "claude-byok", stop_reason: null, usage: { input_tokens: 300, output_tokens: 0 } } }) +
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } }) +
    ev("content_block_stop", { index: 0 }) +
    ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 30 } }) +
    ev("message_stop", {})
  );
}

/** The last user text in a Chat Completions or Anthropic Messages request body. */
function lastChatUserText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return (m.content as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ");
  }
  return "";
}

/** The last user text in a Responses request body. */
function lastUserText(body: Record<string, unknown>): string {
  const input = Array.isArray(body.input) ? (body.input as Array<Record<string, unknown>>) : [];
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i]!;
    if (item.role !== "user") continue;
    if (typeof item.content === "string") return item.content;
    if (Array.isArray(item.content)) {
      return (item.content as Array<{ text?: string }>).map((c) => c.text ?? "").join(" ");
    }
  }
  return "";
}

export async function startOnboardingStack(t: TestContext, options: {
  vars?: Record<string, string>; emailBinding?: boolean; fakeEmail?: boolean;
  /** Freebuff configured as in production (tag id on the ingress, ingest key on the Worker), visitors from the US. */
  freebuff?: boolean;
} = {}): Promise<Stack> {
  // ---- Fake identity providers and the Luna upstream, one local server ----
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "onboarding-key", alg: "RS256", use: "sig" };
  let nextIdentity: IdpIdentity | null = null;
  const codes = new Map<string, { identity: IdpIdentity; nonce?: string }>();
  const ghTokens = new Map<string, IdpIdentity>();
  const stackState = {
    idp: { googleAuthorizations: 0 },
    luna: { calls: 0, failWith: null } as Stack["luna"],
    turnstile: { calls: 0, failNext: false },
    byok: { openrouter: 0, anthropic: 0 },
  };
  let base = "";

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", base);
    const body = await readBody(req);
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    // Google OIDC
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, { authorization_endpoint: `${base}/google/auth`, token_endpoint: `${base}/google/token`, jwks_uri: `${base}/google/jwks` });
    }
    if (url.pathname === "/google/jwks") return json(200, { keys: [jwk] });
    if (url.pathname === "/google/auth" || url.pathname === "/login/oauth/authorize") {
      const identity = nextIdentity;
      if (!identity) return json(400, { error: "the test did not pick an identity (idp.signInAs)" });
      if (url.pathname === "/google/auth") stackState.idp.googleAuthorizations++;
      const code = `idp_code_${randomBytes(8).toString("hex")}`;
      codes.set(code, { identity, nonce: url.searchParams.get("nonce") ?? undefined });
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === "/google/token") {
      const form = new URLSearchParams(body);
      const entry = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      if (!entry || !form.get("code_verifier")) return json(400, { error: "invalid_grant" });
      const idToken = await new SignJWT({
        sub: entry.identity.id, email: entry.identity.email, email_verified: entry.identity.emailVerified ?? true,
        name: entry.identity.name ?? entry.identity.email, nonce: entry.nonce, azp: GOOGLE_CLIENT_ID,
      }).setProtectedHeader({ alg: "RS256", kid: "onboarding-key" }).setIssuer(base).setAudience(GOOGLE_CLIENT_ID)
        .setIssuedAt().setExpirationTime("5m").sign(privateKey);
      return json(200, { id_token: idToken, access_token: "google-access-test-only", token_type: "Bearer" });
    }
    // GitHub
    if (url.pathname === "/login/oauth/access_token") {
      const parsed = JSON.parse(body || "{}") as { code?: string };
      const entry = codes.get(parsed.code ?? "");
      codes.delete(parsed.code ?? "");
      if (!entry) return json(200, { error: "bad_verification_code" });
      const token = `gh_test_${randomBytes(8).toString("hex")}`;
      ghTokens.set(token, entry.identity);
      return json(200, { access_token: token, token_type: "bearer" });
    }
    // GitHub's token check for an OAuth app (POST /applications/{client_id}/token, basic auth with the app's secret).
    if (url.pathname === `/api/applications/${GITHUB_CLIENT_ID}/token` && req.method === "POST") {
      if (req.headers.authorization !== `Basic ${Buffer.from(`${GITHUB_CLIENT_ID}:github-secret-test-only`).toString("base64")}`) {
        return json(401, { message: "Requires authentication" });
      }
      const identity = ghTokens.get((JSON.parse(body || "{}") as { access_token?: string }).access_token ?? "");
      if (!identity) return json(404, { message: "Not Found" });
      return json(200, { app: { client_id: GITHUB_CLIENT_ID }, user: { id: Number(identity.id), login: identity.email.split("@")[0] } });
    }
    if (url.pathname === "/api/user" || url.pathname === "/api/user/emails") {
      const identity = ghTokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
      if (!identity) return json(401, { message: "Bad credentials" });
      if (url.pathname === "/api/user") {
        return json(200, { id: Number(identity.id), login: identity.email.split("@")[0], name: identity.name ?? null, email: null });
      }
      return json(200, [{ email: identity.email, primary: true, verified: identity.emailVerified ?? true },
        ...(identity.verifiedSecondaryEmails ?? []).map(email => ({ email, primary: false, verified: true }))]);
    }
    // Azure OpenAI Luna (Responses API)
    if (url.pathname.endsWith("/openai/v1/responses")) {
      stackState.luna.calls++;
      await stackState.luna.onRequest?.(body);
      if (stackState.luna.failWith) {
        return json(stackState.luna.failWith, { error: { code: "test_failure", message: "Luna failure injected by the test" } });
      }
      const prompt = lastUserText(JSON.parse(body || "{}") as Record<string, unknown>);
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(lunaStream(`luna ok: ${prompt.slice(0, 200)}`));
    }
    // A tenant's own OpenRouter key (Chat Completions) and Anthropic key (Messages)
    if (url.pathname === "/byok-openrouter/chat/completions" || url.pathname === "/byok-anthropic/v1/messages") {
      const openrouter = url.pathname.startsWith("/byok-openrouter");
      const auth = openrouter ? req.headers.authorization : req.headers["x-api-key"];
      const key = openrouter ? "Bearer sk-or-tenant-own-key" : "sk-ant-tenant-own-key";
      if (auth !== key) return json(401, { error: { message: `fake BYOK upstream: wrong key ${String(auth).slice(0, 20)}` } });
      stackState.byok[openrouter ? "openrouter" : "anthropic"]++;
      const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
      const prompt = lastChatUserText(parsed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.end(openrouter
        ? chatCompletionsStream(String(parsed.model ?? ""), `byok openrouter ok: ${prompt.slice(0, 200)}`)
        : anthropicStream(`byok anthropic ok: ${prompt.slice(0, 200)}`));
    }
    json(404, { error: "not faked", path: url.pathname });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));

  // ---- The Worker, configured like production's signup path ----
  const dir = mkdtempSync(join(tmpdir(), "camelrun-onboarding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  // The test entry point can expire OAuth codes, simulate account-email recording a verified address,
  // and swap in a fake Email Service binding.
  const wrapper = join(dir, "onboarding-entry.ts");
  const entry = JSON.stringify(fileURLToPath(new URL("../../worker/src/index.ts", import.meta.url)));
  const sandboxEntry = JSON.stringify(fileURLToPath(new URL("../../codemode-sandbox/src/index.ts", import.meta.url)));
  const teamsEntry = JSON.stringify(fileURLToPath(new URL("../../worker/src/console-teams.ts", import.meta.url)));
  const emailFixture = JSON.stringify(fileURLToPath(new URL("../fixtures/onboarding-email.ts", import.meta.url)));
  writeFileSync(wrapper, `
import worker, { TenantDO as ProductionTenant, upsertKeyedAgent } from ${entry};
import { handlePreviewRequest } from ${JSON.stringify(fileURLToPath(new URL("../../worker/src/previews.ts", import.meta.url)))};
import { acceptPendingInviteOnVerified } from ${teamsEntry};
import { fetchWithTestEmail } from ${emailFixture};
export class TenantDO extends ProductionTenant {
  verifyPasswordEmailForTest(email: string) {
    return this.ctx.storage.sql.exec("UPDATE console_accounts SET email_verified=lower(trim(email)), email_verified_at=? WHERE email=? AND password_hash IS NOT NULL RETURNING id", Date.now(), email).one().id;
  }
}
export * from ${entry};
export { FixturePreviewDO } from ${JSON.stringify(fileURLToPath(new URL("../fixtures/preview.ts", import.meta.url)))};
export { CodemodeSandbox } from ${sandboxEntry};
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export default {
  ...worker,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const preview = handlePreviewRequest(request, env, ctx, upsertKeyedAgent);
    if (preview) return preview;
    if (url.pathname === "/_onboarding/preview" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      const fixture = env.PREVIEW_DO.getByName("preview:" + env.PREVIEW_CAMPAIGN);
      if (request.method === "POST") {
        const {tenant, agent, advanceSeconds, providerFault, stopped} = await request.json();
        if (typeof stopped === "boolean") await fixture.setStopped(stopped);
        else if (advanceSeconds !== undefined) await fixture.advance(advanceSeconds);
        else if (providerFault !== undefined) await fixture.failNext(providerFault);
        else await fixture.successfulWorkspaceRun(tenant, agent);
      }
      return Response.json(await fixture.audit());
    }
    if (url.pathname === "/_onboarding/verify-password-email" && request.method === "POST" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      const directory = env.TENANT_DO.getByName("__console_accounts__");
      const { email, hook } = await request.json();
      const id = await directory.verifyPasswordEmailForTest(email);
      if (hook === false) return Response.json({ status: "verified" });
      return Response.json(await acceptPendingInviteOnVerified(env, id));
    }
    if (url.pathname === "/_onboarding/expire-oauth-code" && request.headers.get("x-admin-key") === env.ADMIN_SECRET) {
      const key = \`oauth/codes/\${await sha256Hex(url.searchParams.get("code") ?? "")}.json\`;
      const record = await env.MEDIA_BUCKET.get(key);
      if (!record) return Response.json({ expired: false }, { status: 404 });
      const value = await record.json();
      await env.MEDIA_BUCKET.put(key, JSON.stringify({ ...value, expiresAt: Date.now() - 1_000 }));
      return Response.json({ expired: true });
    }
    return ${options.fakeEmail ? "fetchWithTestEmail(worker, request, env, ctx)" : "worker.fetch(request, env, ctx)"};
  },
};
`);
  writeFileSync(config, JSON.stringify({
    name: "camelrun-onboarding-test",
    main: wrapper,
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      // Production's values (worker/wrangler.production.jsonc) for everything a new account meets.
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
      PUBLIC_HOSTNAMES: CAMELAI_HOSTS,
      SIGNUP_MODE: "open",
      AUTO_SUSPEND_ENABLED: "true",
      AUTO_SUSPEND_MODE: "log",
      CAMELFS_BACKEND: "cloudflare",
      DEFAULT_MODEL: "azure/gpt-6-luna",
      VOICE_PUBLIC_URL: ORIGIN,
      // Stricter than production (which has them off): new-tenant quotas on, so a first action proves it fits.
      NEW_TENANT_QUOTAS_ENABLED: "true",
      TURNSTILE_SITE_KEY,
      TURNSTILE_SECRET: "turnstile-secret-test-only",
      AZURE_OPENAI_LUNA_ENDPOINT: base,
      AZURE_OPENAI_LUNA_API_KEY: "luna-key-test-only",
      // Production has platform keys for these; a new account's request must be refused for credit, not for a key.
      ANTHROPIC_API_KEY: "anthropic-platform-key-test-only",
      OPENAI_API_KEY: "openai-platform-key-test-only",
      OPENROUTER_API_KEY: "openrouter-platform-key-test-only",
      ADMIN_SECRET,
      VAULT_SECRET,
      OPS_REPORT_SOURCE: "live",
      ALLOW_MOCK_MODELS: "1",
      // Console sign-in proof (security review R2): the Worker checks the provider's proof against the same fakes.
      CONSOLE_OAUTH_PROOF: "required",
      GOOGLE_CLIENT_ID,
      GOOGLE_ISSUER: base,
      GITHUB_API_URL: `${base}/api`,
      GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: "github-secret-test-only",
      ...(options.freebuff ? { FREEBUFF_INGEST_KEY: "fbadv_test_onboarding" } : {}),
      ...options.vars,
    },
    send_email: options.emailBinding ? [{ name: "EMAIL", allowed_sender_addresses: ["no-reply@mail.camelai.com"] }] : [],
    r2_buckets: [
      { binding: "MEDIA_BUCKET", bucket_name: "onboarding-media" },
      { binding: "CAMELFS_BUCKET", bucket_name: "onboarding-camelfs" },
    ],
    durable_objects: {
      bindings: [
        { name: "PREVIEW_DO", class_name: "FixturePreviewDO" },
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ],
    },
    workflows: [
      { name: "onboarding-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
      { name: "onboarding-openai-automation", binding: "OPENAI_AUTOMATION_WORKFLOW", class_name: "OpenAIAutomationWorkflow" },
    ],
    migrations: [
      { tag: "v1", new_sqlite_classes: ["FixturePreviewDO", "SignupGuardDO", "TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
      { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
    ],
  }));

  const unexpectedOutbound: string[] = [];
  const freebuffPosts: Array<Record<string, unknown>> = [];
  const worker = await unstable_startWorker({
    config,
    dev: {
      persist: false,
      logLevel: "none",
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      // Every fetch the Worker makes to the internet comes here.
      outboundService: async (request: Request) => {
        const url = new URL(request.url);
        if (url.hostname === "challenges.cloudflare.com" && url.pathname === "/turnstile/v0/siteverify") {
          stackState.turnstile.calls++;
          const form = new URLSearchParams(await request.text());
          const response = form.get("response");
          // Preview fixtures only. Deliberately return success twice to exercise local replay protection.
          if (response?.startsWith("fixture-preview-")) {
            if (response.endsWith("-expired")) return Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
            if (response.endsWith("-secret")) return Response.json({ success: false, "error-codes": ["invalid-input-secret"] });
            if (response.endsWith("-offline")) return new Response(null, { status: 503 });
            return Response.json({
              success: true,
              action: response.startsWith("fixture-preview-claim") ? "preview_claim" : "preview_activate",
              hostname: response.endsWith("-host") ? "wrong.example" : "run.camelai.com",
            });
          }
          const action = response === TURNSTILE_PASS ? "signup" : response === TURNSTILE_PASS_SIGNIN ? "signin"
            : response === TURNSTILE_PASS_RESET ? "password_reset" : null;
          const ok = !stackState.turnstile.failNext && action !== null;
          stackState.turnstile.failNext = false;
          // The action and hostname the widget reports: its form, on the host the browser used.
          return Response.json(ok
            ? { success: true, action, hostname: "run.camelai.com" }
            : { success: false, "error-codes": ["invalid-input-response"] });
        }
        if (options.freebuff && url.origin === "https://freebuff.com" && url.pathname === "/api/advertisers/conversions" && request.method === "POST") {
          if (request.headers.get("authorization") !== "Bearer fbadv_test_onboarding") return Response.json({ error: "unauthorized" }, { status: 401 });
          freebuffPosts.push(await request.json() as Record<string, unknown>);
          return Response.json({ accepted: true, campaignId: "onboarding" });
        }
        if (url.origin === base) {
          // Miniflare's Request is not this process's Request class: copy it.
          const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
          return fetch(request.url, { method: request.method, headers: [...request.headers.entries()], body });
        }
        if (request.method === "GET" && url.origin === "https://openrouter.ai" && url.pathname === "/api/v1/models") {
          return Response.json({
            data: [
              { id: "google/gemma-4-31b-it:free", pricing: { prompt: "0", completion: "0" } },
              { id: "anthropic/claude-haiku-5.5", pricing: { prompt: "0.0000001", completion: "0.0000005" } },
              { id: "deepseek/deepseek-v4.1-flash", pricing: { prompt: "0.00000012", completion: "0.00000048" } },
              { id: "meta/muse-ember", pricing: { prompt: "0.00000012", completion: "0.00000048" } },
            ],
          });
        }
        unexpectedOutbound.push(`${request.method} ${url.origin}${url.pathname}`);
        return new Response("onboarding stack: outbound host not faked", { status: 502 });
      },
    } as never,
  });
  t.after(() => worker.dispose());

  const toWorker = async (req: Request): Promise<Response> => {
    const res = await worker.fetch(req.url, {
      method: req.method,
      headers: [...req.headers.entries()],
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    return res as unknown as Response;
  };

  const ingressEnv = {
    PUBLIC_HOSTNAMES: CAMELAI_HOSTS,
    OPS_ALLOWED_EMAIL_DOMAINS: "camelai.com,qaml.ai",
    V2: { fetch: toWorker },
    ADMIN_SECRET,
    CONSOLE_SESSION_SECRET,
    SIGNUP_MODE: "open" as const,
    TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET: "turnstile-secret-test-only",
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: "google-secret-test-only",
    GOOGLE_ISSUER: base,
    GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: "github-secret-test-only",
    GITHUB_WEB_URL: base,
    GITHUB_API_URL: `${base}/api`,
    ...(options.freebuff ? { FREEBUFF_TAG_ID: "fbt_NmZ9ovRTQ2GKCERpFjZVLw" } : {}),
    ASSETS: {
      fetch: async () => new Response("<!doctype html><html><body>console</body></html>", { status: 200, headers: { "content-type": "text/html" } }),
    },
  };

  const ingress = (path: string, init: RequestInit & { origin?: string; ip?: string } = {}) => {
    const { origin = ORIGIN, ip = "198.51.100.10", ...rest } = init;
    const headers = new Headers(rest.headers);
    // Cloudflare sets this on every request; the signup limiter keys on it.
    headers.set("cf-connecting-ip", ip);
    if (options.freebuff && !headers.has("cf-ipcountry")) headers.set("cf-ipcountry", "US");
    return ingressWorker.fetch(new Request(`${origin}${path}`, { ...rest, headers, redirect: "manual" }), ingressEnv as never);
  };

  const stack: Stack = {
    ingress,
    admin: (path, init = {}) => worker.fetch(`${ORIGIN}${path}`, {
      method: init.method ?? "GET",
      headers: { "X-Admin-Key": ADMIN_SECRET, "X-Ops-Viewer": "onboarding-test@camelai.com", ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(60_000),
    }) as unknown as Promise<Response>,
    api: (token, path, init = {}) => ingress(path, {
      origin: init.origin,
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: { Authorization: `Bearer ${token}`, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
    idp: {
      signInAs(identity) {
        nextIdentity = identity;
      },
      get googleAuthorizations() {
        return stackState.idp.googleAuthorizations;
      },
    },
    turnstile: stackState.turnstile,
    luna: stackState.luna,
    byok: { openrouterBaseUrl: `${base}/byok-openrouter`, anthropicBaseUrl: `${base}/byok-anthropic`, calls: stackState.byok },
    unexpectedOutbound,
    freebuffPosts,
  };
  return stack;
}

/** Follows the redirects a browser would through the ingress and the fake IdP, keeping cookies. Returns the last response. */
export async function browse(stack: Stack, jar: CookieJar, startPath: string, opts: { origin?: string; ip?: string; maxHops?: number } = {}): Promise<{ res: Response; url: URL }> {
  let url = new URL(startPath, opts.origin ?? ORIGIN);
  for (let hop = 0; hop < (opts.maxHops ?? 10); hop++) {
    let res: Response;
    if (url.origin === ORIGIN || url.origin === AGENTS_ORIGIN) {
      res = jar.take(await stack.ingress(url.pathname + url.search, { origin: url.origin, ip: opts.ip, headers: { Cookie: jar.header() } }));
    } else if (url.hostname === "127.0.0.1") {
      res = await fetch(url, { redirect: "manual" });
    } else {
      // A redirect to the MCP client (its registered redirect_uri): the browser stops here.
      return { res: new Response(null, { status: 302, headers: { location: url.href } }), url };
    }
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !location) return { res, url };
    url = new URL(location, url);
  }
  throw new Error(`too many redirects from ${startPath}`);
}

/** What the console SPA does for a brand-new user: the Turnstile widget's token, then Google or GitHub. */
export async function signUpWithProvider(stack: Stack, jar: CookieJar, identity: IdpIdentity, next?: string, ip?: string) {
  stack.idp.signInAs(identity);
  const start = `/console/auth/${identity.provider}${next ? `?next=${encodeURIComponent(next)}` : ""}`;
  return browse(stack, jar, start, { ip });
}

/** The consent page for an authorize URL, approved. Returns the client callback URL (code or error). */
export async function approveConsent(stack: Pick<Stack, "ingress">, jar: CookieJar, authorizePath: string, opts: { origin?: string; decision?: "allow" | "deny" } = {}): Promise<URL> {
  const origin = opts.origin ?? ORIGIN;
  const consent = jar.take(await stack.ingress(authorizePath, { origin, headers: { Cookie: jar.header() } }));
  const html = await consent.text();
  assert.equal(consent.status, 200, `consent page: ${consent.status} ${consent.headers.get("location") ?? html.slice(0, 300)}`);
  const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
  assert.ok(csrf, "the consent page has a CSRF token");
  const form = new URLSearchParams(new URL(authorizePath, origin).search);
  form.set("decision", opts.decision ?? "allow");
  form.set("csrf_token", csrf);
  const decided = jar.take(await stack.ingress("/oauth/authorize", {
    origin,
    method: "POST",
    headers: { Cookie: jar.header(), Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }));
  assert.equal(decided.status, 302, `consent decision: ${decided.status} ${await decided.text()}`);
  return new URL(decided.headers.get("location")!);
}

export function mcpPost(
  stack: Stack,
  token: string,
  payload: unknown,
  opts: { path?: string; origin?: string; sessionId?: string; headers?: Record<string, string> } = {},
) {
  return stack.ingress(opts.path ?? "/mcp", {
    origin: opts.origin,
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: MCP_ACCEPT,
      ...(opts.sessionId ? { "Mcp-Session-Id": opts.sessionId } : {}),
      ...opts.headers,
    },
    body: JSON.stringify(payload),
  });
}

/** Calls an MCP tool and returns its parsed JSON text result; fails the test on a tool error. */
export async function callTool(stack: Stack, token: string, name: string, args: Record<string, unknown>, opts: { origin?: string } = {}): Promise<any> {
  const res = await mcpPost(stack, token, { jsonrpc: "2.0", id: `${name}-${Date.now()}`, method: "tools/call", params: { name, arguments: args } }, opts);
  assert.equal(res.status, 200, `tools/call ${name}: HTTP ${res.status}`);
  const msg = await readMcp(res);
  assert.equal(msg.error, undefined, `tools/call ${name}: ${JSON.stringify(msg.error)}`);
  const text = msg.result?.content?.[0]?.text ?? "";
  assert.notEqual(msg.result?.isError, true, `tools/call ${name} failed: ${text}`);
  return JSON.parse(text);
}

export async function tokenRequest(stack: Pick<Stack, "ingress">, params: Record<string, string>, origin = ORIGIN): Promise<{ status: number; body: Record<string, any> }> {
  const res = await stack.ingress("/oauth/token", {
    origin,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  let body: Record<string, any>;
  try {
    body = JSON.parse(text);
  } catch {
    assert.fail(`/oauth/token answered ${res.status} with non-JSON: ${text.slice(0, 300)}`);
  }
  return { status: res.status, body };
}
