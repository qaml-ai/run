/**
 * Hosted MCP parity tools (`hosted-mcp-repos.ts`, `lib/mcp-repos-bound.ts`, `camelfs/repo-ops.ts`):
 * - `repos_read` (`get`, `history`, `diff`, `read_all` paged <=48KB, `list_tokens` [disallowOAuth + repo:write])
 * - `repos_write` (`create`, `delete`[confirm], `fork`, `refs`[delete confirm], `lease`, `restore`[confirm], `write_batch`, `upload_blob`)
 * - `swarms_read` (`list`), `swarms_write` (`delete`[confirm]), `fan_out` (`timeoutSeconds`)
 * - `agent_maintenance_read` (`list_runs`, `get_deletion`), `agent_maintenance_write` (`ensure_repo`, `compact`, `reset_context`[confirm], `import_history`[confirm])
 * - `delete_agent` (`keepRepo`), `get_history` (`before`), `abort_agent` (`supersedeInputs`)
 * - REST regression checks for extracted core functions (`camelfs/repo-ops.ts`, `swarm/service.ts`, `agent-run-start.ts`, `agent/import-history-input.ts`)
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sealConsoleSession } from "../ingress/console.ts";
import ingressWorker from "../ingress/index.ts";
import { CamelRun } from "../sdk/src/index.ts";
import { normalizeImportHistoryInput } from "../worker/src/agent/import-history-input.ts";
import { fanOutSwarmInput } from "../worker/src/lib/fan-out.ts";
import { boundJsonReply, MCP_REPOS_DEFAULT_MAX_BYTES } from "../worker/src/lib/mcp-repos-bound.ts";
import { ApiError } from "../worker/src/types.ts";
import { withOpsMcp } from "./helpers/ops-mcp.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-admin-secret-mcp-repos";
const VAULT_SECRET = "test-vault-secret-mcp-repos-32bytes!";
const CONSOLE_SESSION_SECRET = "test-console-secret-mcp-repos";
const ORIGIN = "https://run.camelai.com";
const MCP_ACCEPT = "application/json, text/event-stream";

function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function blobHashHex(bytes: Uint8Array): string {
  return createHash("sha256").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

function parseSseJsonMessages(raw: string): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (!dataLines.length) continue;
    const payload = dataLines.join("\n");
    if (!payload) continue;
    try {
      out.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE lines
    }
  }
  return out;
}

async function readMcpJson(res: {
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}): Promise<Record<string, any> | undefined> {
  const ct = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  if (ct.includes("text/event-stream")) {
    return parseSseJsonMessages(raw).find((m) => "result" in m || "error" in m);
  }
  const parsed = raw ? JSON.parse(raw) : undefined;
  const arr = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  return arr.find((m) => "result" in m || "error" in m);
}

describe("mcp-repos pure unit helpers", () => {
  it("boundJsonReply keeps head keys first and bounds arrays/objects to valid JSON <= maxBytes", () => {
    const items = Array.from({ length: 120 }, (_, i) => ({
      index: i,
      payload: `entry-${i}-` + "x".repeat(600),
    }));
    const bounded = boundJsonReply({
      repoId: "repo_1",
      total: 120,
      offset: 0,
      limit: 120,
      returned: 120,
      items,
    });
    const serialized = JSON.stringify(bounded);
    assert.ok(Buffer.byteLength(serialized, "utf8") <= MCP_REPOS_DEFAULT_MAX_BYTES, "reply exceeds 40 KB");
    assert.doesNotThrow(() => JSON.parse(serialized));
    const keys = Object.keys(bounded);
    assert.ok(keys.indexOf("nextCursor") < keys.indexOf("items"), "cursor must precede array");
    assert.ok(keys.indexOf("returned") < keys.indexOf("items"), "returned must precede array");
    assert.equal(bounded.returned, (bounded.items as unknown[]).length);
    assert.equal(bounded.nextCursor, String(bounded.returned));
    assert.ok(bounded.truncated && typeof bounded.truncated === "object");

    // Oversized single item falls back gracefully while preserving valid JSON
    const singleBig = boundJsonReply({
      repoId: "repo_2",
      truncated: false,
      files: [{ path: "big.txt", content: "z".repeat(60_000) }],
    }, { maxBytes: 4_000, restHint: "use read_file" });
    const singleJson = JSON.stringify(singleBig);
    assert.ok(Buffer.byteLength(singleJson, "utf8") <= 4_000);
    assert.equal(singleBig.truncated, true);
    assert.ok(singleBig.truncatedFields && typeof singleBig.truncatedFields === "object");
  });

  it("normalizeImportHistoryInput validates body and matches REST validation", () => {
    const ok = normalizeImportHistoryInput({
      messages: [{ seq: 1, runId: null, role: "user", content: { text: "hi" }, tokensEst: 1, createdAt: 100 }],
      append: true,
      compaction: null,
      appendFromAgentId: "agt_1",
    });
    assert.equal(ok.append, true);
    assert.equal(ok.appendFromAgentId, "agt_1");
    assert.equal(ok.messages?.length, 1);

    for (const bad of [null, "str", [], { messages: "not-array" }, { appendFromAgentId: 123 }]) {
      assert.throws(() => normalizeImportHistoryInput(bad), (err: unknown) => err instanceof ApiError && err.status === 400);
    }
  });

  it("fanOutSwarmInput forwards timeoutSeconds", () => {
    const { input } = fanOutSwarmInput({ prompt: "Check {{item}}", items: ["a"], timeoutSeconds: 45 });
    assert.equal(input.timeoutSeconds, 45);
  });
});

test("Hosted MCP repos, swarms, agent maintenance, param fixes, and answer_input OAuth security E2E", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-mcp-repos-"));
  const configPath = join(dir, "wrangler.json");
  writeFileSync(configPath, JSON.stringify({
    name: "camelrun-mcp-repos-test",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      SIGNUP_MODE: "open",
      AUTH_RATE_LIMIT_ENABLED: "false",
      ADMIN_SECRET,
      VAULT_SECRET,
      PUBLIC_HOSTNAMES: "run.camelai.com,agents.camelai.dev",
      CAMELFS_BACKEND: "cloudflare",
      ALLOW_MOCK_MODELS: "1",
      DEFAULT_MODEL: "mock/default",
      VOICE_PUBLIC_URL: ORIGIN,
      DURABLE_TASK_ENGINE: "durable_object",
    },
    r2_buckets: [
      { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-mcp-repos" },
      { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-mcp-repos" },
    ],
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO", "DurableTaskDO"] },
    ],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const worker = await startTestWorker({ config: configPath, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  await waitForWorkerHealth(baseUrl);

  const fetcher = worker.fetch.bind(worker) as unknown as typeof fetch;
  const tenant = await CamelRun.createTenant({
    baseUrl: ORIGIN,
    fetch: fetcher,
    adminKey: ADMIN_SECRET,
    name: "mcp-repos-tenant",
    initialCreditsUsd: 25,
  });

  // Wire ingressWorker to mint a real OAuth aro_ token for the same tenant
  const ingressEnv = withOpsMcp({
    ...CAMELAI_INGRESS,
    V2: {
      fetch: async (req: Request) => {
        const res = await worker.fetch(req.url, {
          method: req.method,
          headers: [...req.headers.entries()],
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        return res as unknown as Response;
      },
    },
    ADMIN_SECRET,
    CONSOLE_SESSION_SECRET,
    OPS_ALLOWED_EMAILS: "owner@example.com",
    ASSETS: { fetch: async () => new Response("console", { status: 200 }) },
  });
  const ingressFetch = (path: string, init?: RequestInit) =>
    ingressWorker.fetch(new Request(`${ORIGIN}${path}`, init), ingressEnv);

  const signupRes = await worker.fetch(`${ORIGIN}/v2/admin/console/oauth-login`, {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "google",
      externalId: "google-mcp-repos-1",
      emailVerified: true,
      email: "owner@example.com",
      login: "owner@example.com",
      name: "Repo Owner",
    }),
  });
  assert.equal(signupRes.status, 200);
  const oauthUser = (await signupRes.json()) as { tenantId: string; apiKey: string; email: string };
  await worker.fetch(`${ORIGIN}/v2/admin/ops/account/credits`, {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify({ tenantId: oauthUser.tenantId, amountUsd: 10, note: "oauth test" }),
  });

  const redirectUri = "http://127.0.0.1:49211/cb";
  const regRes = await ingressFetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "TestOAuth", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(regRes.status, 201);
  const client = (await regRes.json()) as { client_id: string };
  const codeVerifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const authQuery = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    code_challenge: pkceS256(codeVerifier),
    code_challenge_method: "S256",
    state: "st1",
    scope: "agents mcp",
  }).toString();
  const sessionCookie = await sealConsoleSession(
    {
      tenantId: oauthUser.tenantId,
      apiKey: oauthUser.apiKey,
      email: oauthUser.email,
      login: oauthUser.email,
      name: "Repo Owner",
      provider: "google",
      identityVerified: true,
      exp: Date.now() + 3600_000,
    },
    CONSOLE_SESSION_SECRET,
  );
  const consentRes = await ingressFetch(`/oauth/authorize?${authQuery}`, {
    headers: { Cookie: `cr_console=${sessionCookie}` },
  });
  assert.equal(consentRes.status, 200);
  const consentHtml = await consentRes.text();
  const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(consentHtml)?.[1] ?? "";
  const csrfCookie = /cr_oauth_csrf=([^;]+)/.exec(consentRes.headers.get("set-cookie") ?? "")?.[1] ?? "";
  const approveRes = await ingressFetch("/oauth/authorize", {
    method: "POST",
    headers: {
      Cookie: `cr_console=${sessionCookie}; cr_oauth_csrf=${csrfCookie}`,
      Origin: ORIGIN,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `${authQuery}&decision=allow&csrf_token=${encodeURIComponent(csrfToken)}`,
  });
  assert.equal(approveRes.status, 302);
  const authCode = new URL(approveRes.headers.get("location")!).searchParams.get("code") ?? "";
  const tokenRes = await ingressFetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  });
  assert.equal(tokenRes.status, 200);
  const oauthToken = ((await tokenRes.json()) as { access_token: string }).access_token;
  assert.match(oauthToken, /^aro_/);

  let rpcId = 1;
  async function rpc(method: string, params: Record<string, unknown>, bearer = tenant.apiKey) {
    const res = await worker.fetch(`${ORIGIN}/v2/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        Accept: MCP_ACCEPT,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(res.status, 200, `${method} returned HTTP ${res.status}`);
    return (await readMcpJson(res))!;
  }

  async function callTool(name: string, args: Record<string, unknown>, bearer = tenant.apiKey) {
    const msg = await rpc("tools/call", { name, arguments: args }, bearer);
    const text = msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { isError: Boolean(msg.result?.isError || msg.error), text, json };
  }

  async function api(method: string, path: string, body?: unknown, bearer = tenant.apiKey) {
    const res = await worker.fetch(`${ORIGIN}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, text, json };
  }

  async function mintScopedKey(name: string, scopes: string[], authKey = tenant.apiKey): Promise<string> {
    const res = await api("POST", "/v2/tokens", { name, scopes }, authKey);
    assert.equal(res.status, 201, res.text);
    return res.json.token as string;
  }

  // 1. tools/list: new tools, annotations, parameter additions, held-back actions omitted
  const listed = await rpc("tools/list", {});
  const tools = listed.result.tools as Array<{
    name: string;
    annotations?: Record<string, unknown>;
    inputSchema: { properties: Record<string, any>; required?: string[] };
  }>;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  for (const name of ["repos_read", "swarms_read", "agent_maintenance_read"]) {
    const tool = byName.get(name);
    assert.ok(tool, `missing tool ${name}`);
    assert.equal(tool.annotations?.readOnlyHint, true, `${name} readOnlyHint`);
    assert.equal(tool.annotations?.destructiveHint, false, `${name} destructiveHint`);
  }
  for (const name of ["repos_write", "swarms_write", "agent_maintenance_write"]) {
    const tool = byName.get(name);
    assert.ok(tool, `missing tool ${name}`);
    assert.equal(tool.annotations?.readOnlyHint, false, `${name} readOnlyHint`);
    assert.equal(tool.annotations?.destructiveHint, true, `${name} destructiveHint`);
  }
  assert.deepEqual(byName.get("repos_read")!.inputSchema.properties.action.enum, [
    "get", "history", "diff", "read_all", "list_tokens",
  ]);
  assert.deepEqual(byName.get("repos_write")!.inputSchema.properties.action.enum, [
    "create", "delete", "fork", "refs", "lease", "restore", "write_batch", "upload_blob",
  ]);
  assert.ok(byName.get("delete_agent")!.inputSchema.properties.keepRepo);
  assert.equal(byName.get("delete_agent")!.inputSchema.properties.confirm, undefined, "delete_agent must stay backward-compatible");
  assert.ok(byName.get("get_history")!.inputSchema.properties.before);
  assert.ok(byName.get("abort_agent")!.inputSchema.properties.supersedeInputs);
  assert.ok(byName.get("answer_input")!.inputSchema.properties.actor);
  assert.ok(byName.get("fan_out")!.inputSchema.properties.timeoutSeconds);

  // 2. CamelFS repos_write + repos_read + REST byte-identical checks
  const created = await callTool("repos_write", { action: "create", name: "mcp-repo-main" });
  assert.equal(created.isError, false, created.text);
  const repoId = created.json.repoId as string;
  assert.ok(repoId.startsWith("repo_"));

  const got = await callTool("repos_read", { action: "get", repoId });
  assert.equal(got.isError, false, got.text);
  assert.equal(got.json.repoId, repoId);
  assert.ok(Array.isArray(got.json.refs) && got.json.refs.length >= 1);

  const restGet = await api("GET", `/v2/repos/${repoId}`);
  assert.equal(restGet.status, 200);
  assert.equal(restGet.json.repoId, repoId);
  assert.equal(restGet.json.refs.length, got.json.refs.length);

  const w1 = await callTool("repos_write", {
    action: "write_batch",
    repoId,
    puts: [
      { path: "a.txt", content: "alpha-1\n" },
      { path: "b.txt", content: "bravo-1\n" },
      { path: "sub/c.txt", content: "charlie-1\n" },
    ],
    message: "commit one",
  });
  assert.equal(w1.isError, false, w1.text);
  const c1 = w1.json.commit as string;

  const w2 = await callTool("repos_write", {
    action: "write_batch",
    repoId,
    expectedCommit: c1,
    puts: [{ path: "b.txt", content: "bravo-2\n" }],
    moves: [{ from: "sub/c.txt", to: "sub/d.txt" }],
    deletes: ["a.txt"],
    message: "commit two",
  });
  assert.equal(w2.isError, false, w2.text);
  const c2 = w2.json.commit as string;
  assert.notEqual(c1, c2);

  // History paging
  const hist1 = await callTool("repos_read", { action: "history", repoId, limit: 1 });
  assert.equal(hist1.isError, false, hist1.text);
  assert.equal(hist1.json.commits.length, 1);
  assert.equal(hist1.json.commits[0].commit, c2);
  assert.ok(hist1.json.nextCursor);
  const hist2 = await callTool("repos_read", { action: "history", repoId, limit: 1, cursor: hist1.json.nextCursor });
  assert.equal(hist2.isError, false);
  assert.equal(hist2.json.commits[0].commit, c1);

  // Diff
  const diff = await callTool("repos_read", { action: "diff", repoId, from: c1, to: c2 });
  assert.equal(diff.isError, false, diff.text);
  assert.equal(diff.json.identical, false);
  assert.equal(diff.json.summary.modified, 1);
  assert.equal(diff.json.summary.added, 1);
  assert.equal(diff.json.summary.deleted, 2);

  // upload_blob + write_batch blob ref + oversized refusal
  const blobPayload = new TextEncoder().encode("uploaded-via-mcp-blob\n");
  const blobUp = await callTool("repos_write", {
    action: "upload_blob",
    repoId,
    base64: Buffer.from(blobPayload).toString("base64"),
  });
  assert.equal(blobUp.isError, false, blobUp.text);
  assert.equal(blobUp.json.hash, blobHashHex(blobPayload));
  assert.equal(blobUp.json.size, blobPayload.byteLength);

  const badBlob = await callTool("repos_write", {
    action: "upload_blob",
    repoId,
    content: "mismatch",
    hash: "0".repeat(64),
  });
  assert.equal(badBlob.isError, true);
  assert.match(badBlob.text, /422|blob_mismatch/);

  const tooBigBlob = await callTool("repos_write", {
    action: "upload_blob",
    repoId,
    content: "a".repeat(1_048_577),
  });
  assert.equal(tooBigBlob.isError, true);
  assert.match(tooBigBlob.text, /413|file_too_large/);

  const w3 = await callTool("repos_write", {
    action: "write_batch",
    repoId,
    puts: [{ path: "from-blob.txt", blob: blobUp.json.hash }],
    message: "attach blob",
  });
  assert.equal(w3.isError, false, w3.text);
  const readBlobFile = await callTool("read_file", { repoId, path: "from-blob.txt" });
  assert.equal(readBlobFile.json.content, "uploaded-via-mcp-blob\n");

  // read_all bounded pagination (< 48 KB) + oversized single file truncation
  const bigRepoRes = await callTool("repos_write", { action: "create", name: "mcp-big-repo" });
  const bigRepoId = bigRepoRes.json.repoId as string;
  await callTool("repos_write", {
    action: "write_batch",
    repoId: bigRepoId,
    puts: [
      { path: "01.txt", content: "A".repeat(12_000) },
      { path: "02.txt", content: "B".repeat(12_000) },
      { path: "03.txt", content: "C".repeat(12_000) },
      { path: "04-giant.txt", content: "G".repeat(70_000) },
      { path: "05-tail.txt", content: "tail-content" },
    ],
    message: "seed large files",
  });
  const seenPaths: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await callTool("repos_read", { action: "read_all", repoId: bigRepoId, maxBytes: 28_000, ...(cursor ? { cursor } : {}) });
    assert.equal(page.isError, false, page.text);
    assert.ok(Buffer.byteLength(page.text, "utf8") <= 48 * 1024, `read_all page ${pages} exceeded 48 KB`);
    const keys = Object.keys(page.json);
    assert.ok(keys.indexOf("returned") < keys.indexOf("files"), "metadata must precede files array");
    for (const f of page.json.files) seenPaths.push(f.path);
    pages++;
    cursor = page.json.nextCursor;
    if (!cursor) break;
    assert.ok(pages < 10, "pagination loop");
  }
  assert.deepEqual(seenPaths, ["01.txt", "02.txt", "03.txt", "04-giant.txt", "05-tail.txt"]);
  assert.ok(pages >= 3, `expected multi-page read_all, got ${pages}`);

  // refs + lease + fork + restore + delete confirmations
  const refCreate = await callTool("repos_write", { action: "refs", repoId, ref: "refs/heads/feat", commit: c1 });
  assert.equal(refCreate.isError, false, refCreate.text);
  assert.equal(refCreate.json.ref, "refs/heads/feat");

  const refDelNoConfirm = await callTool("repos_write", { action: "refs", repoId, ref: "refs/heads/feat", delete: true });
  assert.equal(refDelNoConfirm.isError, true);
  assert.match(refDelNoConfirm.text, /confirmation_required/);

  const refDelOk = await callTool("repos_write", { action: "refs", repoId, ref: "refs/heads/feat", delete: true, confirm: true });
  assert.equal(refDelOk.isError, false, refDelOk.text);

  const leased = await callTool("repos_write", { action: "lease", repoId, holder: "holder-a", ttlMs: 30_000 });
  assert.equal(leased.isError, false, leased.text);
  assert.equal(leased.json.holder, "holder-a");
  const conflictWrite = await callTool("repos_write", {
    action: "write_batch",
    repoId,
    holder: "holder-b",
    puts: [{ path: "x.txt", content: "no" }],
  });
  assert.equal(conflictWrite.isError, true);
  assert.match(conflictWrite.text, /409|ref_leased/);
  const released = await callTool("repos_write", { action: "lease", repoId, holder: "holder-a", release: true });
  assert.equal(released.isError, false, released.text);

  const forked = await callTool("repos_write", { action: "fork", repoId, name: "mcp-repo-fork", shallow: true });
  assert.equal(forked.isError, false, forked.text);
  const forkId = forked.json.repoId as string;

  const restoreNoConfirm = await callTool("repos_write", { action: "restore", repoId, targetCommit: c1 });
  assert.equal(restoreNoConfirm.isError, true);
  assert.match(restoreNoConfirm.text, /confirmation_required/);
  const restoreOk = await callTool("repos_write", { action: "restore", repoId, targetCommit: c1, confirm: true });
  assert.equal(restoreOk.isError, false, restoreOk.text);
  const restoredA = await callTool("read_file", { repoId, path: "a.txt" });
  assert.equal(restoredA.json.content, "alpha-1\n");

  const delRepoNoConfirm = await callTool("repos_write", { action: "delete", repoId: forkId });
  assert.equal(delRepoNoConfirm.isError, true);
  assert.match(delRepoNoConfirm.text, /confirmation_required/);
  const delRepoOk = await callTool("repos_write", { action: "delete", repoId: forkId, confirm: true });
  assert.equal(delRepoOk.isError, false, delRepoOk.text);
  assert.equal((await callTool("repos_read", { action: "get", repoId: forkId })).isError, true);

  // Repo tokens: list_tokens metadata only, disallowOAuth + repo:write scope
  const mintedRepoTok = await api("POST", `/v2/repos/${repoId}/tokens`, { mode: "read", label: "ci-reader" });
  assert.equal(mintedRepoTok.status, 201, mintedRepoTok.text);
  const rawRepoSecret = mintedRepoTok.json.token as string;
  assert.match(rawRepoSecret, /^cr_repo_/);

  const tokensMeta = await callTool("repos_read", { action: "list_tokens", repoId });
  assert.equal(tokensMeta.isError, false, tokensMeta.text);
  assert.equal(tokensMeta.json.tokens.length, 1);
  assert.equal(tokensMeta.json.tokens[0].label, "ci-reader");
  assert.ok(!tokensMeta.text.includes(rawRepoSecret), "list_tokens must never return plaintext repo token");

  const repoReadKey = await mintScopedKey("repo-read-only", ["mcp", "repo:read"]);
  const agentReadKey = await mintScopedKey("agent-read-only", ["mcp", "agent:read"]);
  const agentRunKey = await mintScopedKey("agent-run-only", ["mcp", "agent:run"]);
  const agentAdminKey = await mintScopedKey("agent-admin-only", ["mcp", "agent:admin"]);

  assert.equal((await callTool("repos_read", { action: "get", repoId }, repoReadKey)).isError, false);
  const deniedListTokens = await callTool("repos_read", { action: "list_tokens", repoId }, repoReadKey);
  assert.equal(deniedListTokens.isError, true);
  assert.match(deniedListTokens.text, /403|forbidden/i);
  assert.equal((await callTool("repos_write", { action: "create", name: "nope" }, repoReadKey)).isError, true);
  assert.equal((await callTool("repos_read", { action: "get", repoId }, agentReadKey)).isError, true);

  // OAuth caller is allowed on repos_read(get) for their own tenant, denied on list_tokens (disallowOAuth)
  const oauthRepo = await callTool("repos_write", { action: "create", name: "oauth-repo" }, oauthToken);
  assert.equal(oauthRepo.isError, false, oauthRepo.text);
  const oauthListTokens = await callTool("repos_read", { action: "list_tokens", repoId: oauthRepo.json.repoId }, oauthToken);
  assert.equal(oauthListTokens.isError, true);
  assert.match(oauthListTokens.text, /403|forbidden|OAuth/i);

  // REST repo route sanity checks (read-all, diff, blobs, fork)
  const restReadAll = await api("GET", `/v2/repos/${repoId}/read-all`);
  assert.equal(restReadAll.status, 200);
  assert.ok(Array.isArray(restReadAll.json.files));
  const restDiff = await api("GET", `/v2/repos/${repoId}/diff?from=${c1}&to=${c2}`);
  assert.equal(restDiff.status, 200);
  assert.equal(restDiff.json.summary.modified, 1);

  // 3. Swarms: fan_out(timeoutSeconds), swarms_read, swarms_write(delete confirm)
  const fan = await callTool("fan_out", {
    prompt: "Echo {{item}}",
    items: ["one", "two"],
    preset: "camelrun/plain",
    timeoutSeconds: 60,
    wait: true,
  });
  assert.equal(fan.isError, false, fan.text);
  const swarmId = fan.json.swarmId as string;
  assert.ok(swarmId.startsWith("swm_"));

  const swarmsList = await callTool("swarms_read", { action: "list", limit: 10 });
  assert.equal(swarmsList.isError, false, swarmsList.text);
  assert.ok(swarmsList.json.swarms.some((s: any) => s.id === swarmId));
  assert.ok(Object.keys(swarmsList.json).indexOf("returned") < Object.keys(swarmsList.json).indexOf("swarms"));

  // REST GET /v2/swarms
  const restSwarms = await api("GET", "/v2/swarms?limit=10");
  assert.equal(restSwarms.status, 200);
  assert.ok(restSwarms.json.swarms.some((s: any) => s.id === swarmId));

  assert.equal((await callTool("swarms_write", { action: "delete", swarmId, confirm: true }, agentReadKey)).isError, true);
  const delSwarmNoConfirm = await callTool("swarms_write", { action: "delete", swarmId });
  assert.equal(delSwarmNoConfirm.isError, true);
  assert.match(delSwarmNoConfirm.text, /confirmation_required/);
  const delSwarmOk = await callTool("swarms_write", { action: "delete", swarmId: `swarm:${swarmId}`, confirm: true });
  assert.equal(delSwarmOk.isError, false, delSwarmOk.text);
  assert.equal(delSwarmOk.json.deleted, true);

  const swarmsAfter = await callTool("swarms_read", { action: "list", limit: 10 });
  assert.equal(swarmsAfter.json.swarms.some((s: any) => s.id === swarmId), false);

  // 4. Agent maintenance + get_history(before) + abort_agent(supersedeInputs) + delete_agent(keepRepo)
  const upAgent = await callTool("upsert_agent", {
    key: "maint-agent",
    model: "mock/default",
    builtins: ["human"],
  });
  assert.equal(upAgent.isError, false, upAgent.text);

  // Scope checks on agent_maintenance_write
  assert.equal((await callTool("agent_maintenance_write", { action: "ensure_repo", agent: "maint-agent" }, agentRunKey)).isError, true);
  assert.equal((await callTool("agent_maintenance_write", { action: "compact", agent: "maint-agent" }, agentAdminKey)).isError, true);
  assert.equal((await callTool("agent_maintenance_write", { action: "compact", agent: "maint-agent" }, agentReadKey)).isError, true);

  const ensuredRepo = await callTool("agent_maintenance_write", { action: "ensure_repo", agent: "maint-agent" }, agentAdminKey);
  assert.equal(ensuredRepo.isError, false, ensuredRepo.text);
  assert.ok(String(ensuredRepo.json.repoId).startsWith("repo_"));

  for (const msg of ["turn-1", "turn-2", "turn-3"]) {
    const sent = await callTool("send_message", { agent: "maint-agent", message: msg, wait: true });
    assert.equal(sent.isError, false, sent.text);
  }

  const runsPage1 = await callTool("agent_maintenance_read", { action: "list_runs", agent: "maint-agent", limit: 2 }, agentReadKey);
  assert.equal(runsPage1.isError, false, runsPage1.text);
  assert.equal(runsPage1.json.total, 3);
  assert.equal(runsPage1.json.runs.length, 2);
  assert.ok(runsPage1.json.nextCursor);
  assert.ok(Object.keys(runsPage1.json).indexOf("nextCursor") < Object.keys(runsPage1.json).indexOf("runs"));
  const runsPage2 = await callTool("agent_maintenance_read", {
    action: "list_runs",
    agent: "maint-agent",
    limit: 2,
    cursor: runsPage1.json.nextCursor,
  });
  assert.equal(runsPage2.json.runs.length, 1);

  // get_history before="latest" and numeric before
  const latestHist = await callTool("get_history", { agent: "maint-agent", before: "latest", limit: 2 });
  assert.equal(latestHist.isError, false, latestHist.text);
  assert.equal(latestHist.json.messages.length, 2);
  assert.ok(typeof latestHist.json.nextBefore === "number");
  const earlierHist = await callTool("get_history", { agent: "maint-agent", before: latestHist.json.nextBefore, limit: 2 });
  assert.equal(earlierHist.isError, false, earlierHist.text);
  assert.ok(earlierHist.json.messages.length >= 1);
  assert.equal((await callTool("get_history", { agent: "maint-agent", after: 0, before: "latest" })).isError, true);

  // compact + reset_context + import_history
  const compacted = await callTool("agent_maintenance_write", { action: "compact", agent: "maint-agent", summary: "Compacted" }, agentRunKey);
  assert.equal(compacted.isError, false, compacted.text);

  const resetNoConfirm = await callTool("agent_maintenance_write", { action: "reset_context", agent: "maint-agent", summary: "Reset" }, agentRunKey);
  assert.equal(resetNoConfirm.isError, true);
  assert.match(resetNoConfirm.text, /confirmation_required/);
  const resetOk = await callTool("agent_maintenance_write", { action: "reset_context", agent: "maint-agent", summary: "Reset", confirm: true }, agentRunKey);
  assert.equal(resetOk.isError, false, resetOk.text);

  const importNoConfirm = await callTool("agent_maintenance_write", {
    action: "import_history",
    agent: "maint-agent",
    append: true,
    messages: [{ seq: 1, runId: null, role: "user", content: { text: "Imported note" }, tokensEst: 3, createdAt: Date.now() }],
  }, agentAdminKey);
  assert.equal(importNoConfirm.isError, true);
  assert.match(importNoConfirm.text, /confirmation_required/);
  const importOk = await callTool("agent_maintenance_write", {
    action: "import_history",
    agent: "maint-agent",
    append: true,
    confirm: true,
    messages: [{ seq: 1, runId: null, role: "user", content: { text: "Imported note" }, tokensEst: 3, createdAt: Date.now() }],
  }, agentAdminKey);
  assert.equal(importOk.isError, false, importOk.text);
  assert.equal(importOk.json.imported, 1);

  // abort_agent supersedeInputs
  const paused = await callTool("send_message", {
    agent: "maint-agent",
    message: '[CALL:ask_human {"question":"Continue?"}]',
    wait: true,
  });
  assert.equal(paused.isError, false, paused.text);
  assert.equal(paused.json.status, "input_required");
  assert.equal((await callTool("list_inputs", { agent: "maint-agent" })).json.inputs.length, 1);
  const aborted = await callTool("abort_agent", { agent: "maint-agent", supersedeInputs: true });
  assert.equal(aborted.isError, false, aborted.text);
  assert.equal((await callTool("list_inputs", { agent: "maint-agent" })).json.inputs.length, 0);

  // 5. delete_agent with keepRepo: true + agent_maintenance_read(get_deletion)
  const keepAgent = await callTool("upsert_agent", { key: "keep-repo-agent", model: "mock/default" });
  const keepAgentId = keepAgent.json.id as string;
  const keepEnsured = await callTool("agent_maintenance_write", { action: "ensure_repo", agent: keepAgentId });
  const keptRepoId = keepEnsured.json.repoId as string;

  const delAgentRes = await callTool("delete_agent", { agent: "keep-repo-agent", keepRepo: true });
  assert.equal(delAgentRes.isError, false, delAgentRes.text);
  assert.equal(delAgentRes.json.keepRepo, true);

  let delState = await callTool("agent_maintenance_read", { action: "get_deletion", agent: keepAgentId });
  assert.equal(delState.isError, false, delState.text);
  assert.equal(delState.json.object, "agent_deletion");
  assert.equal(delState.json.keepRepo, true);
  for (let i = 0; i < 40 && delState.json.status === "deleting"; i++) {
    await new Promise((r) => setTimeout(r, 150));
    delState = await callTool("agent_maintenance_read", { action: "get_deletion", agent: keepAgentId });
  }
  assert.equal(delState.json.status, "deleted", `expected deleted, got ${delState.text}`);
  const keptRepoCheck = await callTool("repos_read", { action: "get", repoId: keptRepoId });
  assert.equal(keptRepoCheck.isError, false, "keepRepo: true must preserve owned repository");
});
