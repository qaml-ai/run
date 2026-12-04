/**
 * Differential API harness: boots this tree's Worker in workerd (wrangler's unstable_startWorker, as the E2E suites
 * do) against a local camelfsd and a fake upstream, runs the request corpus (`corpus.ts`) and writes every exchange
 * to a JSON file. Run the same harness on two trees and compare the files with `diff.ts`.
 *
 *   node --experimental-strip-types --disable-warning=ExperimentalWarning difftest/harness.ts out.json
 *
 * Needs camelfsd built at camelfsd/bin/camelfsd. Every key the run uses is made by the run itself.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { runCorpus } from "./corpus.ts";
import { Recorder } from "./recorder.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CAMELFSD = join(ROOT, "camelfsd/bin/camelfsd");
export const ADMIN_SECRET = "difftest-admin-secret";
const VAULT_SECRET = "difftest-vault-secret-32-bytes-minimum!!";
const CAMELFS_TOKEN = "difftest-camelfs-token";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(url: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${url}`);
}

/** Fake upstream: Anthropic import source, OpenAI import source, LangGraph Agent Server, webhook sink. */
function startFake(): Promise<{ server: Server; url: string }> {
  const LG_KEY = "lg-source-key";
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: any;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const p = url.pathname;
    if (p.startsWith("/sink")) return json(200, { ok: true });
    if (p.startsWith("/redirect")) { res.writeHead(302, { location: "http://169.254.169.254/" }); res.end(); return; }
    if (p.startsWith("/notjson")) { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>"); return; }
    if (p.startsWith("/lg")) {
      const path = p.slice(3);
      if (req.headers["x-api-key"] !== LG_KEY) return json(401, { detail: "Invalid API key" });
      const offset = Number(body?.offset ?? 0);
      const A = "11111111-1111-4111-8111-111111111111";
      const T = "22222222-2222-4222-8222-222222222222";
      if (path === "/assistants/search") return json(200, offset ? [] : [{ assistant_id: A, graph_id: "agent", name: "Research", config: { configurable: { model: "openai:gpt-4.1", system_prompt: "Research things." } }, metadata: {}, version: 1, created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z" }]);
      if (path === `/assistants/${A}/schemas`) return json(200, { graph_id: "agent", state_schema: { properties: { messages: {}, todos: {}, files: {} } } });
      if (path === "/threads/search") return json(200, offset ? [] : [{ thread_id: T, status: "idle", metadata: { assistant_id: A, graph_id: "agent" } }]);
      if (path === `/threads/${T}/state`) return json(200, { values: { messages: [{ type: "human", content: "hi", id: "m1" }, { type: "ai", content: "hello", id: "m2" }], todos: [], files: {} }, metadata: { assistant_id: A }, created_at: "2026-11-02T00:00:00Z" });
      if (path === `/threads/${T}/history`) return json(200, []);
      if (path === "/store/namespaces") return json(200, []);
      if (path === "/store/items/search") return json(200, { items: [] });
      if (path === "/runs/crons/search") return json(200, []);
      return json(404, { detail: `not found ${path}` });
    }
    if (p.startsWith("/anthropic")) {
      if (req.headers["x-api-key"] !== "sk-ant-difftest") return json(401, { type: "error", error: { type: "authentication_error", message: "bad key" } });
      const page = (data: unknown[]) => json(200, { data, next_page: null });
      const path = p.slice("/anthropic".length);
      const agent = { id: "agent_011SRC", type: "agent", name: "Imported", description: null, system: "Be brief.", model: { id: "mock/echo" }, tools: [], mcp_servers: [], skills: [], metadata: {}, version: 1, created_at: "2026-10-01T00:00:00.000Z", updated_at: "2026-10-01T00:00:00.000Z", archived_at: null };
      if (path === "/v1/agents") return page([agent]);
      if (path === "/v1/agents/agent_011SRC/versions") return page([agent]);
      if (path === "/v1/agents/agent_011SRC") return json(200, agent);
      if (path === "/v1/environments" || path === "/v1/vaults" || path === "/v1/sessions" || path === "/v1/files") return page([]);
      return json(404, { type: "error", error: { type: "not_found_error", message: path } });
    }
    if (p.startsWith("/openai")) {
      if (req.headers.authorization !== "Bearer sk-oai-difftest") return json(401, { error: { message: "bad key", type: "invalid_request_error", code: "invalid_api_key" } });
      const path = p.slice("/openai".length);
      if (path.startsWith("/v1/agents")) return json(200, { object: "list", data: [], has_more: false, first_id: null, last_id: null });
      return json(200, { object: "list", data: [], has_more: false });
    }
    json(404, { error: "not found" });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const a = server.address();
    resolve({ server, url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}` });
  }));
}

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out) throw new Error("usage: harness.ts <out.json>");
  if (!existsSync(CAMELFSD)) throw new Error(`build camelfsd first: ${CAMELFSD}`);
  const dir = mkdtempSync(join(tmpdir(), "difftest-"));
  const fake = await startFake();
  const fsPort = await freePort();
  const camelfsd: ChildProcess = spawn(
    CAMELFSD,
    ["--listen", `127.0.0.1:${fsPort}`, "--data-dir", join(dir, "camelfs"), "--backend", "local", "--vm-driver", "local", "--dev-token", CAMELFS_TOKEN],
    { stdio: "ignore" },
  );
  await waitFor(`http://127.0.0.1:${fsPort}/healthz`);
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "camelrun-worker-v2",
    main: join(ROOT, "worker/src/index.ts"),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
      SIGNUP_MODE: "open",
      STRIPE_MODE: "test",
      ADMIN_SECRET,
      VAULT_SECRET,
      CAMELFS_URL: `http://127.0.0.1:${fsPort}`,
      CAMELFS_DEV_TOKEN: CAMELFS_TOKEN,
      DEFAULT_MODEL: "mock/default",
      CHANNEL_EMAIL_DOMAIN: "agents.localhost",
      COMPAT_ANTHROPIC_API_ORIGIN: `${fake.url}/anthropic`,
      OPENAI_IMPORT_BASE_URL: `${fake.url}/openai/v1`,
    },
    send_email: [{ name: "CHANNEL_EMAIL" }],
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "difftest-media" }],
    queues: {
      producers: [{ binding: "EVENTS_QUEUE", queue: "camelrun-events-v2" }],
      consumers: [{ queue: "camelrun-events-v2", max_batch_size: 25, max_batch_timeout: 1, max_retries: 1 }],
    },
    workflows: [
      { name: "camelrun-worker-v2-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
      { name: "camelrun-worker-v2-openai-automation", binding: "OPENAI_AUTOMATION_WORKFLOW", class_name: "OpenAIAutomationWorkflow" },
      { name: "camelrun-worker-v2-abuse-stop", binding: "ABUSE_STOP_WORKFLOW", class_name: "AbuseStopWorkflow" },
      { name: "camelrun-worker-v2-abuse-unsuspend", binding: "ABUSE_UNSUSPEND_WORKFLOW", class_name: "AbuseUnsuspendWorkflow" },
    ],
    durable_objects: {
      bindings: [
        { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
        { name: "AGENTCORE_DO", class_name: "AgentCoreDO" },
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "CHANNEL_DO", class_name: "ChannelDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      ],
    },
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
      { tag: "signup-abuse-v1", new_sqlite_classes: ["SignupGuardDO"] },
      { tag: "agentcore-compat-v1", new_sqlite_classes: ["AgentCoreDO"] },
      { tag: "channels-v1", new_sqlite_classes: ["ChannelDO"] },
    ],
  }));
  const port = await freePort();
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none", inspector: false },
  } as Parameters<typeof unstable_startWorker>[0]);
  const base = `http://127.0.0.1:${port}`;
  await waitFor(`${base}/healthz`, 60_000);
  const rec = new Recorder(base);
  const started = Date.now();
  try {
    await runCorpus(rec, { base, adminSecret: ADMIN_SECRET, fake: fake.url });
  } catch (err) {
    rec.fatal = String((err as Error)?.stack ?? err);
    console.error("corpus aborted:", err);
  } finally {
    writeFileSync(out, JSON.stringify({ entries: rec.entries, fatal: rec.fatal, ms: Date.now() - started }, null, 1));
    console.log(`wrote ${rec.entries.length} entries to ${out} in ${Date.now() - started} ms`);
    await worker.dispose().catch(() => {});
    camelfsd.kill("SIGKILL");
    await new Promise<void>((r) => fake.server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
