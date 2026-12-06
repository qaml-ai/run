#!/usr/bin/env node
// The production onboarding canary (.github/workflows/onboarding-canary.yml, hourly). It walks what a new user's
// client walks against https://run.camelai.com, as a dedicated canary account, and keeps one GitHub issue open while
// any step fails. It never reads or writes customer data: only the canary account's own agent and the public
// discovery documents.
//
//   node scripts/ci/onboarding-canary.mjs run         # the hourly check (the workflow)
//   node scripts/ci/onboarding-canary.mjs bootstrap   # once, by a human: connect the canary account over OAuth
//
// Steps (each is a named check in the issue):
//   discovery       401 challenge on /mcp, RFC 9728 and RFC 8414 documents on run.camelai.com and agents.camelai.dev
//   registration    RFC 7591 registration with ChatGPT's redirect URI
//   authorize       a signed-out authorize lands on /console/sign-in with the request kept, and sign-in offers Google
//   oauth_refresh   the stored refresh token rotates (the new one is saved before it is used)
//   mcp_tools       initialize and tools/list over the OAuth token, with the first-session tools present
//   mcp_first_run   tools/call upsert_agent and send_message (wait) on the default model, reply received
//   api_first_run   with CANARY_TENANT_KEY: create an agent, run it, read the reply, delete it
//
// Environment: CANARY_TENANT_KEY, CANARY_MCP_CLIENT_ID, CANARY_MCP_REFRESH_TOKEN (all required), CANARY_SECRETS_TOKEN
// (a token that may write this repository's Actions secrets, to save the rotated refresh token), GH_TOKEN (issues),
// GITHUB_REPOSITORY, CANARY_ORIGIN (default https://run.camelai.com), CANARY_DRY_RUN=1 (print the issue, do not write).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

export const ISSUE_TITLE = "Production onboarding canary is failing";
export const REQUIRED_SECRETS = ["CANARY_TENANT_KEY", "CANARY_MCP_CLIENT_ID", "CANARY_MCP_REFRESH_TOKEN", "CANARY_SECRETS_TOKEN"];
export const FIRST_SESSION_TOOLS = ["whoami", "list_agents", "upsert_agent", "send_message", "get_run"];
const MCP_ACCEPT = "application/json, text/event-stream";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const BOOTSTRAP_PORT = 51_999;

/** The names of required settings that are missing or blank. */
export function missingSecrets(env, names = REQUIRED_SECRETS) {
  return names.filter((name) => !String(env[name] ?? "").trim());
}

/** Removes anything token-shaped from text that goes into a public issue or log. */
export function redact(text) {
  return String(text)
    .replace(/\b(cr_live_|aro_|arr_|arc_|mcs_|ghp_|github_pat_)[A-Za-z0-9_.\-]+/g, "$1[redacted]")
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .slice(0, 500);
}

export class CheckFailure extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** The issue body for failed checks. Only check names, statuses and redacted messages. */
export function issueBody(results, { runUrl, origin }) {
  const failed = results.filter((r) => !r.ok);
  const lines = [
    `The hourly onboarding canary failed against ${origin} at ${new Date().toISOString()}.`,
    "",
    "| Check | Result | Detail |",
    "|---|---|---|",
    ...results.map((r) => `| \`${r.name}\` | ${r.ok ? "ok" : r.skipped ? "skipped" : "**failed**"} | ${r.ok ? `${r.ms} ms` : redact(r.detail).replaceAll("|", "\\|")} |`),
    "",
    `Failed: ${failed.map((r) => `\`${r.name}\``).join(", ")}.`,
    runUrl ? `Run: ${runUrl}` : "",
    "",
    "What each check covers and how to rerun it: `scripts/ci/onboarding-canary.mjs`. The same flows run before every merge in `v2/tests/onboarding-*.test.ts`.",
  ];
  return lines.filter((l, i, all) => l !== "" || all[i - 1] !== "").join("\n");
}

function assert(condition, message, status) {
  if (!condition) throw new CheckFailure(message, status);
}

async function http(origin, path, init = {}) {
  const res = await fetch(new URL(path, origin), { redirect: "manual", signal: AbortSignal.timeout(init.timeoutMs ?? 30_000), ...init });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

function parseMcp(res) {
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    for (const block of res.text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data);
        if ("result" in msg || "error" in msg) return msg;
      } catch { /* keep-alive */ }
    }
    return null;
  }
  return res.json;
}

async function mcp(origin, token, method, params, id = 1) {
  const res = await http(origin, "/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: MCP_ACCEPT },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    timeoutMs: 120_000,
  });
  assert(res.status === 200, `${method}: HTTP ${res.status} ${res.text}`, res.status);
  const msg = parseMcp(res);
  assert(msg && !msg.error, `${method}: ${JSON.stringify(msg?.error ?? res.text)}`);
  return msg.result;
}

async function tool(origin, token, name, args) {
  const result = await mcp(origin, token, "tools/call", { name, arguments: args });
  const text = result?.content?.[0]?.text ?? "";
  assert(result?.isError !== true, `${name}: ${text}`);
  return JSON.parse(text);
}

const pkce = () => {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

export function checks(env) {
  const origin = env.CANARY_ORIGIN || "https://run.camelai.com";
  const hosts = [origin, ...(origin === "https://run.camelai.com" ? ["https://agents.camelai.dev"] : [])];
  const state = { access: null };
  return [
    ["discovery", async () => {
      for (const host of hosts) {
        const challenge = await http(host, "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: MCP_ACCEPT }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' });
        assert(challenge.status === 401, `${host}/mcp without a token: HTTP ${challenge.status}`, challenge.status);
        const metadata = /resource_metadata="([^"]+)"/.exec(challenge.headers.get("www-authenticate") ?? "")?.[1];
        assert(metadata === `${host}/.well-known/oauth-protected-resource/mcp`, `${host}: challenge names ${metadata}`);
        const prm = await http(host, "/.well-known/oauth-protected-resource/mcp");
        assert(prm.status === 200 && prm.json?.resource === `${host}/mcp`, `${host} protected-resource metadata: ${prm.status} ${prm.text}`, prm.status);
        const issuer = prm.json.authorization_servers?.[0];
        const as = await http(issuer, "/.well-known/oauth-authorization-server");
        assert(as.status === 200 && as.json?.issuer === issuer, `${issuer} authorization-server metadata: ${as.status} ${as.text}`, as.status);
        assert(as.json.code_challenge_methods_supported?.includes("S256"), "S256 not advertised");
        assert(as.json.registration_endpoint === `${issuer}/oauth/register`, `registration endpoint ${as.json.registration_endpoint}`);
      }
    }],
    ["registration", async () => {
      const res = await http(origin, "/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "camelRun onboarding canary", redirect_uris: [CHATGPT_REDIRECT] }) });
      assert(res.status === 201 && /^mcp_/.test(res.json?.client_id ?? ""), `register: ${res.status} ${res.text}`, res.status);
      state.registered = res.json.client_id;
    }],
    ["authorize", async () => {
      assert(state.registered, "needs registration");
      const { challenge } = pkce();
      const query = new URLSearchParams({ response_type: "code", client_id: state.registered, redirect_uri: CHATGPT_REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "canary", resource: `${origin}/mcp`, scope: "agents" });
      const res = await http(origin, `/oauth/authorize?${query}`);
      assert(res.status === 302, `authorize without a session: HTTP ${res.status}`, res.status);
      const signIn = new URL(res.headers.get("location") ?? "", origin);
      assert(signIn.pathname === "/console/sign-in" && signIn.searchParams.get("next") === `/oauth/authorize?${query}`, `authorize sent the browser to ${signIn.pathname}`);
      const page = await http(origin, signIn.pathname + signIn.search);
      assert(page.status === 200, `sign-in page: HTTP ${page.status}`, page.status);
      const methods = await http(origin, "/console/auth/methods");
      assert(methods.status === 200 && methods.json?.google === true && methods.json?.signup === true, `sign-in methods: ${methods.text}`, methods.status);
      const google = await http(origin, `/console/auth/google?next=${encodeURIComponent(`/oauth/authorize?${query}`)}`);
      const to = google.headers.get("location") ?? "";
      assert(google.status === 302 && to.startsWith("https://accounts.google.com/"), `Google sign-in start: ${google.status} ${redact(to)}`, google.status);
    }],
    ["oauth_refresh", async () => {
      const res = await http(origin, "/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: env.CANARY_MCP_CLIENT_ID, refresh_token: env.CANARY_MCP_REFRESH_TOKEN, resource: `${origin}/mcp` }),
      });
      assert(res.status === 200 && res.json?.access_token, `refresh: ${res.status} ${res.json?.error ?? ""} ${res.json?.error_description ?? ""}. If the stored refresh token is lost, run \`node scripts/ci/onboarding-canary.mjs bootstrap\`.`, res.status);
      mask(res.json.access_token);
      mask(res.json.refresh_token);
      saveRefreshToken(env, res.json.refresh_token);
      state.access = res.json.access_token;
    }],
    ["mcp_tools", async () => {
      assert(state.access, "needs oauth_refresh");
      const init = await mcp(origin, state.access, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "camelrun-onboarding-canary", version: "1" } });
      assert(init?.serverInfo?.name === "camelrun", `initialize: ${JSON.stringify(init?.serverInfo)}`);
      const listed = await mcp(origin, state.access, "tools/list", {}, 2);
      const names = new Set((listed?.tools ?? []).map((t) => t.name));
      const missing = FIRST_SESSION_TOOLS.filter((name) => !names.has(name));
      assert(missing.length === 0, `tools/list is missing ${missing.join(", ")}`);
    }],
    ["mcp_first_run", async () => {
      assert(state.access, "needs oauth_refresh");
      await tool(origin, state.access, "upsert_agent", { key: "onboarding-canary-mcp", instructions: "Answer in one word." });
      const ran = await tool(origin, state.access, "send_message", { agent: "onboarding-canary-mcp", message: "Reply with the single word OK.", wait: true, spendLimitUsd: 0.05 });
      assert(ran.status === "completed" && ran.text, `send_message: ${ran.status} ${JSON.stringify(ran.error ?? null)}`);
    }],
    ["api_first_run", async () => {
      const key = env.CANARY_TENANT_KEY;
      const auth = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
      const agent = `onboarding-canary-${Date.now().toString(36)}`;
      const put = await http(origin, `/v2/agents/${agent}`, { method: "PUT", headers: auth, body: JSON.stringify({ instructions: "Answer in one word." }) });
      assert(put.status === 201, `create agent: ${put.status} ${put.json?.error?.code ?? put.text}`, put.status);
      try {
        const run = await http(origin, `/v2/agents/${agent}/runs`, { method: "POST", headers: auth, body: JSON.stringify({ prompt: "Reply with the single word OK.", wait: true, spendLimitUsd: 0.05 }), timeoutMs: 120_000 });
        assert(run.status === 200 && run.json?.status === "completed" && run.json?.text, `first run: ${run.status} ${run.json?.status} ${JSON.stringify(run.json?.error ?? null)}`, run.status);
      } finally {
        await http(origin, `/v2/agents/${agent}`, { method: "DELETE", headers: auth }).catch(() => {});
      }
    }],
  ];
}

function mask(value) {
  if (value && process.env.GITHUB_ACTIONS) process.stdout.write(`::add-mask::${value}\n`);
}

/** Saves the rotated refresh token before anything uses the new access token, so a failure later never loses it. */
function saveRefreshToken(env, token) {
  if (env.CANARY_DRY_RUN === "1") return;
  execFileSync("gh", ["secret", "set", "CANARY_MCP_REFRESH_TOKEN", "-R", env.GITHUB_REPOSITORY], {
    input: token,
    env: { ...process.env, GH_TOKEN: env.CANARY_SECRETS_TOKEN },
    stdio: ["pipe", "ignore", "pipe"],
  });
}

export async function runChecks(env, list = checks(env)) {
  const results = [];
  for (const [name, fn] of list) {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, ok: true, ms: Date.now() - started });
    } catch (error) {
      results.push({ name, ok: false, ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

function gh(args, input) {
  return execFileSync("gh", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
}

function openIssue(repo) {
  const out = gh(["issue", "list", "-R", repo, "--state", "open", "--search", `"${ISSUE_TITLE}" in:title`, "--json", "number,title", "--limit", "20"]);
  return JSON.parse(out).find((i) => i.title === ISSUE_TITLE)?.number ?? null;
}

async function run(env) {
  const missing = missingSecrets(env);
  if (missing.length) {
    console.error(`::error::The onboarding canary is not configured. Missing secrets: ${missing.join(", ")}. See the header of scripts/ci/onboarding-canary.mjs and v2/docs/MONITORING.md ("Onboarding canary").`);
    process.exit(2);
  }
  const results = await runChecks(env);
  for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name} ${r.ok ? `${r.ms} ms` : redact(r.detail)}`);
  const failed = results.some((r) => !r.ok);
  const origin = env.CANARY_ORIGIN || "https://run.camelai.com";
  const runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : "";
  if (env.CANARY_DRY_RUN === "1") {
    if (failed) console.log(issueBody(results, { runUrl, origin }));
  } else {
    const number = openIssue(env.GITHUB_REPOSITORY);
    if (failed) {
      const body = issueBody(results, { runUrl, origin });
      if (number) gh(["issue", "comment", String(number), "-R", env.GITHUB_REPOSITORY, "--body-file", "-"], body);
      else gh(["issue", "create", "-R", env.GITHUB_REPOSITORY, "--title", ISSUE_TITLE, "--body-file", "-"], body);
    } else if (number) {
      gh(["issue", "close", String(number), "-R", env.GITHUB_REPOSITORY, "--comment", `Every onboarding check passed again (${runUrl || "local run"}).`]);
    }
  }
  process.exit(failed ? 1 : 0);
}

/** A human connects the canary account once; the client id and refresh token go straight to the repository secrets. */
async function bootstrap(env) {
  const origin = env.CANARY_ORIGIN || "https://run.camelai.com";
  const repo = env.GITHUB_REPOSITORY || "qaml-ai/run";
  const redirect = `http://127.0.0.1:${BOOTSTRAP_PORT}/callback`;
  const reg = await http(origin, "/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "camelRun onboarding canary", redirect_uris: [redirect] }) });
  if (reg.status !== 201) throw new Error(`register: ${reg.status} ${reg.text}`);
  const clientId = reg.json.client_id;
  const { verifier, challenge } = pkce();
  const st = randomBytes(12).toString("hex");
  const url = `${origin}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: st, resource: `${origin}/mcp`, scope: "agents" })}`;
  console.log(`Sign in as the canary account (not your own) and approve:\n\n  ${url}\n`);
  const code = await new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const back = new URL(req.url ?? "/", redirect);
      res.end("You can close this tab.");
      server.close();
      if (back.searchParams.get("state") !== st) reject(new Error("state mismatch"));
      else if (!back.searchParams.get("code")) reject(new Error(back.searchParams.get("error") ?? "no code"));
      else resolve(back.searchParams.get("code"));
    }).listen(BOOTSTRAP_PORT, "127.0.0.1");
  });
  const tok = await http(origin, "/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: redirect, code_verifier: verifier, resource: `${origin}/mcp` }) });
  if (tok.status !== 200) throw new Error(`token: ${tok.status} ${tok.json?.error}`);
  execFileSync("gh", ["secret", "set", "CANARY_MCP_CLIENT_ID", "-R", repo], { input: clientId, stdio: ["pipe", "inherit", "inherit"] });
  execFileSync("gh", ["secret", "set", "CANARY_MCP_REFRESH_TOKEN", "-R", repo], { input: tok.json.refresh_token, stdio: ["pipe", "inherit", "inherit"] });
  console.log("Saved CANARY_MCP_CLIENT_ID and CANARY_MCP_REFRESH_TOKEN. The hourly workflow keeps the refresh token current.");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2];
  if (mode === "run") await run(process.env);
  else if (mode === "bootstrap") await bootstrap(process.env);
  else {
    console.error("usage: onboarding-canary.mjs run|bootstrap");
    process.exit(64);
  }
}
