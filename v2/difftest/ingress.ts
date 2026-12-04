/**
 * Differential corpus for the ingress Worker (`ingress/index.ts`), called in Node as `tests/ingress.test.ts` does:
 * a stub V2 service binding and a stubbed global fetch record what the ingress forwards, and every response is
 * recorded in the same format as harness.ts.
 *
 *   node --experimental-strip-types --disable-warning=ExperimentalWarning difftest/ingress.ts out.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pickHeaders, type Entry } from "./recorder.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(md|txt)$/.test(url)) {
      const content = readFileSync(new URL(url), "utf8");
      return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(content)};` };
    }
    return nextLoad(url, context);
  },
});

// workerd streams request bodies without undici's `duplex` option; give Node's Request the same behaviour.
const NodeRequest = globalThis.Request;
globalThis.Request = class extends NodeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, init && init.body !== undefined && init.body !== null ? { ...init, duplex: "half" } as RequestInit : init);
  }
} as typeof Request;

const { default: worker } = await import("../ingress/index.ts");

const ADMIN_SECRET = "difftest-ingress-admin";
const SESSION_SECRET = "difftest-session-secret-0123456789abcdef";
const forwarded: Array<Record<string, unknown>> = [];
const origin: Array<Record<string, unknown>> = [];

async function describe(req: Request) {
  let body = "";
  try { body = await req.clone().text(); } catch {}
  const u = new URL(req.url);
  return { method: req.method, host: u.host, path: u.pathname + u.search, auth: req.headers.get("authorization") ? "<present>" : null, admin: req.headers.get("x-admin-key") ? "<present>" : null, tenant: req.headers.get("x-tenant-id"), inm: req.headers.get("if-none-match"), body: body.slice(0, 500) };
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(String(input), init);
  origin.push(await describe(req));
  const u = new URL(req.url);
  if (u.pathname.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "gho_x" });
  if (u.hostname === "api.github.com" && u.pathname === "/user") return Response.json({ id: 1, login: "octo", name: "Octo" });
  if (u.hostname === "api.github.com" && u.pathname === "/user/emails") return Response.json([{ email: "octo@example.com", primary: true, verified: true }]);
  return new Response("origin stub", { status: 599 });
}) as typeof fetch;

const env = {
  PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev",
  OPS_ALLOWED_EMAIL_DOMAINS: "camelai.com,qaml.ai",
  LEGACY_ECS_FALLBACK: "0",
  ADMIN_SECRET,
  CONSOLE_SESSION_SECRET: SESSION_SECRET,
  GITHUB_CLIENT_ID: "gh_id",
  GITHUB_CLIENT_SECRET: "gh_secret",
  GOOGLE_CLIENT_ID: "goog_id",
  GOOGLE_CLIENT_SECRET: "goog_secret",
  OPENAI_APPS_CHALLENGE: "challenge-token",
  ASSETS: {
    async fetch(req: Request) {
      const p = new URL(req.url).pathname;
      if (p === "/index.html" || p === "/") return new Response("<html>console</html>", { headers: { "content-type": "text/html" } });
      if (p === "/assets/main.js") return new Response("console.log(1)", { headers: { "content-type": "application/javascript" } });
      if (p === "/favicon.svg" || p === "/ops-favicon.svg") return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
      if (p === "/ops/index.html" || p === "/ops.html") return new Response("<html>ops</html>", { headers: { "content-type": "text/html" } });
      return new Response("Not Found", { status: 404 });
    },
  },
  V2: {
    async fetch(req: Request) {
      forwarded.push(await describe(req));
      const p = new URL(req.url).pathname;
      if (p === "/v2/admin/console/password-login" || p === "/v2/admin/console/password-signup" || p === "/v2/admin/console/oauth-login") {
        return Response.json({ tenantId: "tnt_0123456789abcdef", apiKey: "cr_live_tnt_0123456789abcdef.a1b2c3_secret", name: "Octo", email: "octo@example.com" });
      }
      if (p === "/v2/admin/console/auth-config") return Response.json({ signupMode: "open" });
      if (p === "/v2/me") return Response.json({ tenantId: "tnt_0123456789abcdef", name: "Octo" });
      return Response.json({ ok: true, from: "v2" }, { status: 200, headers: { "x-from": "v2" } });
    },
  },
};

const entries: Entry[] = [];
const seen = new Set<string>();
async function call(id: string, url: string, init: RequestInit = {}) {
  let key = id;
  for (let n = 2; seen.has(key); n++) key = `${id}#${n}`;
  seen.add(key);
  forwarded.length = 0;
  origin.length = 0;
  const entry: Entry = { id: key, group: "ingress", kind: "http", req: { method: init.method ?? "GET", path: url, auth: "n/a", body: typeof init.body === "string" ? init.body.slice(0, 500) : undefined }, res: {}, ms: 0 };
  const t0 = Date.now();
  try {
    const res = await worker.fetch(new Request(url, { ...init, redirect: "manual" }), env as never);
    const text = await res.text();
    const fwd = forwarded.map((f) => ({ ...f }));
    const org = origin.map((f) => ({ ...f }));
    entry.res = { status: res.status, headers: pickHeaders(res.headers), body: JSON.stringify({ body: text.slice(0, 4000), forwardedToV2: fwd, originFetches: org }) };
  } catch (err) {
    entry.res = { transportError: String((err as Error)?.stack ?? err).slice(0, 2000) };
  }
  entry.ms = Date.now() - t0;
  entries.push(entry);
}

const hosts = ["run.camelai.com", "agents.camelai.dev", "other.example.com", "RUN.CAMELAI.COM", "run.camelai.com:8443"];
const paths = [
  "/", "/v2", "/v2/health", "/v2/agents", "/v2/agents/x/runs", "/v2/mcp", "/mcp", "/mcp/", "/v2agents", "/anthropic", "/anthropic/v1/agents", "/openai/v1", "/openai/v1/agents", "/agentcore", "/agentcore/memories/m/actors",
  "/v1", "/v1/agents", "/%76%31/agents", "/clients/old", "/channels/webhook/ch_123", "/channels/webhook/ch_123/extra", "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp", "/.well-known/openai-apps-challenge", "/.well-known/other", "/oauth/authorize?client_id=x&response_type=code", "/oauth/token", "/oauth/register", "/oauth", "/oauthx",
  "/SKILL.md", "/llms-full.txt", "/llms.txt", "/robots.txt", "/docs", "/docs/x", "/health", "/healthz", "/console", "/console/", "/console/agents", "/console/assets/main.js", "/console/assets/missing.js",
  "/console/auth/methods", "/console/auth/github", "/console/auth/google", "/console/auth/callback?code=x&state=y", "/console/auth/google/callback?code=x&state=y", "/console/v2/me", "/console/v2/agents/x", "/console/%2e%2e/v2/me",
  "/favicon.svg", "/ops", "/ops/", "/ops/?tab=health", "/ops/api/health", "/ops/api/me", "/ops/mcp", "/ops-favicon.svg", "/scan-login", "/v2/scan-login", "/scan-login/mcp", "/nope", "/v2/%zz", "//v2/agents", "/V2/agents",
];
for (const host of hosts) {
  for (const p of paths) {
    await call(`GET ${host}${p}`, `https://${host}${p}`);
    if (host === "run.camelai.com" || host === "other.example.com") {
      await call(`HEAD ${host}${p}`, `https://${host}${p}`, { method: "HEAD" });
      await call(`POST ${host}${p}`, `https://${host}${p}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      await call(`OPTIONS ${host}${p}`, `https://${host}${p}`, { method: "OPTIONS", headers: { origin: "https://evil.example.com", "access-control-request-method": "POST" } });
    }
  }
}
const H = "https://run.camelai.com";
const json = (b: unknown, extra: Record<string, string> = {}) => ({ method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json", origin: H, ...extra } });
await call("console-password-login", `${H}/console/auth/password`, json({ email: "octo@example.com", password: "pw-long-enough-1" }));
await call("console-password-login-noorigin", `${H}/console/auth/password`, { method: "POST", body: JSON.stringify({ email: "a@b.co", password: "x" }), headers: { "content-type": "application/json" } });
await call("console-password-login-badorigin", `${H}/console/auth/password`, json({ email: "a@b.co", password: "x" }, { origin: "https://evil.example.com" }));
await call("console-password-login-badjson", `${H}/console/auth/password`, { method: "POST", body: "{x", headers: { "content-type": "application/json", origin: H } });
await call("console-password-login-empty", `${H}/console/auth/password`, json({}));
await call("console-password-login-form", `${H}/console/auth/password`, { method: "POST", body: "email=a%40b.co&password=x", headers: { "content-type": "application/x-www-form-urlencoded", origin: H } });
await call("console-signup", `${H}/console/auth/signup`, json({ email: "new@example.com", password: "pw-long-enough-1", name: "New" }));
await call("console-signup-empty", `${H}/console/auth/signup`, json({}));
await call("console-signup-turnstile", `${H}/console/auth/signup`, json({ email: "new@example.com", password: "pw-long-enough-1", turnstileToken: "x" }));
await call("console-logout", `${H}/console/auth/logout`, json({}));
await call("console-logout-get", `${H}/console/auth/logout`);
await call("console-github-post", `${H}/console/auth/github`, { method: "POST" });
await call("console-github-next", `${H}/console/auth/github?next=/console/agents`);
await call("console-github-next-evil", `${H}/console/auth/github?next=https://evil.example.com`);
await call("console-github-next-ops", `${H}/console/auth/github?next=/ops/`);
for (const cookie of ["", "camelrun_session=garbage", "camelrun_session=a.b.c", "__Host-camelrun_session=garbage", "x=1; camelrun_session=; y=2"]) {
  await call(`console-v2-me-cookie-${cookie.slice(0, 30)}`, `${H}/console/v2/me`, { headers: { cookie, origin: H, "x-agent-runtime-console": "1" } });
  await call(`ops-api-cookie-${cookie.slice(0, 30)}`, `${H}/ops/api/health`, { headers: { cookie } });
}
for (const m of ["PUT", "GET", "HEAD", "DELETE", "PATCH"]) {
  await call(`console-v2-bearer-${m}`, `${H}/console/v2/agents/x`, { method: m, headers: { authorization: "Bearer fixture", origin: H, "x-agent-runtime-console": "1", "if-none-match": "*" }, ...(m === "PUT" || m === "PATCH" ? { body: "{}" } : {}) });
  await call(`console-v2-bearer-noheader-${m}`, `${H}/console/v2/agents/x`, { method: m, headers: { authorization: "Bearer fixture", origin: H }, ...(m === "PUT" || m === "PATCH" ? { body: "{}" } : {}) });
  await call(`console-v2-bearer-evilorigin-${m}`, `${H}/console/v2/agents/x`, { method: m, headers: { authorization: "Bearer fixture", origin: "https://evil.example.com", "x-agent-runtime-console": "1" }, ...(m === "PUT" || m === "PATCH" ? { body: "{}" } : {}) });
}
await call("ops-spoofed-access", `${H}/ops/api/me`, { headers: { "cf-access-authenticated-user-email": "ceo@camelai.com", "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImNlb0BjYW1lbGFpLmNvbSJ9.fake" } });
await call("ops-mcp-noauth", `${H}/ops/mcp`, json({ jsonrpc: "2.0", id: 1, method: "initialize" }));
await call("ops-mcp-bearer", `${H}/ops/mcp`, json({ jsonrpc: "2.0", id: 1, method: "initialize" }, { authorization: "Bearer cr_oauth_nope" }));
await call("scan-login-mcp-post", `${H}/scan-login/mcp`, json({ jsonrpc: "2.0", id: 1, method: "initialize" }));
await call("mcp-upgrade", `${H}/mcp`, { headers: { upgrade: "websocket" } });
await call("oauth-authorize-signed-in", `${H}/oauth/authorize?client_id=x&response_type=code&redirect_uri=https%3A%2F%2Fc.example.com%2Fcb&code_challenge=abc&code_challenge_method=S256`, { headers: { cookie: "camelrun_session=garbage" } });
await call("legacy-webhook-get", `${H}/channels/webhook/ch_123`);
await call("v2-agents-ws", `${H}/v2/agents/x/ws`, { headers: { upgrade: "websocket" } });
await call("v2-large-body", `${H}/v2/agents/x/runs`, { method: "POST", body: "x".repeat(200_000) });

writeFileSync(process.argv[2] ?? "ingress-out.json", JSON.stringify({ entries }, null, 1));
console.log(`wrote ${entries.length} ingress entries`);
process.exit(0);
