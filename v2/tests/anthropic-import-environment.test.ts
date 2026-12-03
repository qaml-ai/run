import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * A Claude Managed Agents import and the session's environment. The environment comes first, also one a whole-account
 * import did not list (archived at Anthropic), so the session runs under its networking. A session whose environment
 * Anthropic does not have is reported needs_action and refuses new messages, naming why, instead of running with no
 * network; once a later import brings the environment, its next message applies the environment's policy and runs.
 */

const ADMIN_SECRET = "test-admin-secret-anthropic-import-environment";
const VAULT_SECRET = "test-vault-secret-32-bytes-import-env!";
const ANTHROPIC_KEY = "sk-ant-api03-IMPORTENV-k3y-0123456789ab";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

const AGENT = {
  id: "agent_011IMPENV",
  type: "agent",
  name: "Imported",
  description: null,
  system: "Be brief.",
  model: { id: "mock/echo" },
  tools: [],
  mcp_servers: [],
  skills: [],
  metadata: {},
  multiagent: null,
  version: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: null,
};
/** Archived at Anthropic: a whole-account import does not list it, but its session names it. */
const ARCHIVED_ENV = {
  id: "env_011ARCHIVED",
  type: "environment",
  name: "old",
  description: null,
  metadata: {},
  config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.example.com"], allow_mcp_servers: true, allow_package_managers: false } },
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: "2026-10-04T00:00:00.000Z",
};
/** Not at Anthropic during the first import (404), there for the second. */
const LATER_ENV = { ...ARCHIVED_ENV, id: "env_011LATER", name: "later", config: { type: "cloud", networking: { type: "unrestricted" } }, archived_at: null };
const sessionOf = (id: string, environmentId: string) => ({
  id,
  type: "session",
  agent: AGENT,
  environment_id: environmentId,
  title: id,
  metadata: {},
  vault_ids: [],
  resources: [],
  created_at: "2026-10-03T00:00:00.000Z",
  updated_at: "2026-10-03T00:05:00.000Z",
  archived_at: null,
});
const ON_ARCHIVED = sessionOf("sesn_011ONARCHIVED", ARCHIVED_ENV.id);
const ON_LATER = sessionOf("sesn_011ONLATER", LATER_ENV.id);
const EVENTS = [
  { id: "sevt_1", type: "user.message", content: [{ type: "text", text: "hi" }], processed_at: "2026-10-03T00:00:01.000Z" },
  { id: "sevt_2", type: "agent.message", content: [{ type: "text", text: "hello" }], processed_at: "2026-10-03T00:00:02.000Z" },
];

type Item = { kind: string; id: string; status: string; reason: string; next_step?: string };
type Report = {
  environments: { imported: string[]; skipped: string[] };
  sessions: { imported: Array<{ id: string }>; skipped: string[]; failed: unknown[] };
  sessions_ready: Array<{ id: string; ready_to_use: boolean }>;
  warnings: string[];
  items: Item[];
};

describe("Managed Agents import: a session's environment", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fakeAnthropic: Server;
  let laterEnvAvailable = false;
  const fetched: string[] = [];
  let key = "";
  let client: Anthropic;

  const importAs = async (body: Record<string, unknown>): Promise<Report> => {
    const res = await fetch(`${workerUrl}/anthropic/v1/_camelrun/import`, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ anthropic_api_key: ANTHROPIC_KEY, ...body }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as Report;
  };
  const agentState = async (sessionId: string) =>
    (await (await fetch(`${workerUrl}/v2/agents/cma_${sessionId}`, { headers: { authorization: `Bearer ${key}` } })).json()) as { network?: unknown };
  const sendMessage = (sessionId: string, text: string) =>
    client.beta.sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });

  before(async () => {
    fakeAnthropic = createServer((req: IncomingMessage, res) => {
      const url = new URL(req.url ?? "/", "http://fake");
      fetched.push(url.pathname);
      const send = (body: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers["x-api-key"] !== ANTHROPIC_KEY) return send({ type: "error", error: { type: "authentication_error", message: "bad key" } }, 401);
      const page = (data: unknown[]) => send({ data, next_page: null });
      const notFound = () => send({ type: "error", error: { type: "not_found_error", message: url.pathname } }, 404);
      switch (url.pathname) {
        case "/v1/agents": return page([AGENT]);
        case `/v1/agents/${AGENT.id}/versions`: return page([AGENT]);
        case `/v1/agents/${AGENT.id}`: return send(AGENT);
        // The archived environment is not listed (no include_archived), and the other is not there yet.
        case "/v1/environments": return page(laterEnvAvailable ? [LATER_ENV] : []);
        case `/v1/environments/${ARCHIVED_ENV.id}`: return send(ARCHIVED_ENV);
        case `/v1/environments/${LATER_ENV.id}`: return laterEnvAvailable ? send(LATER_ENV) : notFound();
        case "/v1/sessions": return page([ON_ARCHIVED, ON_LATER]);
        case `/v1/sessions/${ON_ARCHIVED.id}`: return send(ON_ARCHIVED);
        case `/v1/sessions/${ON_LATER.id}`: return send(ON_LATER);
        case `/v1/sessions/${ON_ARCHIVED.id}/events`:
        case `/v1/sessions/${ON_LATER.id}/events`:
          return page(EVENTS);
        case "/v1/vaults":
        case "/v1/memory_stores":
        case "/v1/files":
          return page([]);
        default: return notFound();
      }
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    const fakeAnthropicUrl = `http://127.0.0.1:${(fakeAnthropic.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-import-env-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-import-environment-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "http://127.0.0.1:9",
          DEFAULT_MODEL: "mock/default",
          COMPAT_ANTHROPIC_API_ORIGIN: fakeAnthropicUrl,
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          ],
        },
        workflows: [{ name: "cma-import-env-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await delay(50);
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "import-environment", initialCreditsUsd: 5 });
    key = tenant.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: key, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("imports a session's unlisted environment first, and marks a session whose environment is gone", async () => {
    const dry = await importAs({ dry_run: true });
    const report = await importAs({});
    const { dry_run: _d, summary: _s, ...dryRest } = dry as unknown as Record<string, unknown>;
    const { dry_run: _r, summary: _t, ...realRest } = report as unknown as Record<string, unknown>;
    assert.deepEqual(realRest, dryRest, "the real run did what the dry run said");

    // The archived environment was fetched by id and imported before its session.
    assert.ok(fetched.includes(`/v1/environments/${ARCHIVED_ENV.id}`));
    assert.deepEqual(report.environments.imported, [ARCHIVED_ENV.id]);
    const archivedSession = report.items.find((i) => i.kind === "session" && i.id === ON_ARCHIVED.id);
    assert.equal(archivedSession?.status, "imported", JSON.stringify(archivedSession));
    assert.deepEqual((await agentState(ON_ARCHIVED.id)).network, { allowedHosts: ["api.example.com"] }, "it runs under its environment's networking");
    assert.equal((await client.beta.environments.retrieve(ARCHIVED_ENV.id)).archived_at, ARCHIVED_ENV.archived_at);

    // The other environment is not at Anthropic: the session is copied, but needs action, with what to do.
    const laterSession = report.items.find((i) => i.kind === "session" && i.id === ON_LATER.id);
    assert.equal(laterSession?.status, "needs_action", JSON.stringify(laterSession));
    assert.match(laterSession!.reason, /env_011LATER is not in camelRun/);
    assert.match(laterSession!.reason, /takes no new messages/);
    assert.match(laterSession!.next_step ?? "", /session_ids: \["sesn_011ONLATER"\]/);
    assert.deepEqual(report.sessions.imported.map((s) => s.id), [ON_ARCHIVED.id, ON_LATER.id], "its transcript is copied");
    assert.equal(report.sessions_ready.find((s) => s.id === ON_LATER.id)?.ready_to_use, false);
    assert.equal(report.sessions_ready.find((s) => s.id === ON_ARCHIVED.id)?.ready_to_use, true);
    assert.ok(report.warnings.some((w) => w.includes("environment env_011LATER: not found at Anthropic")), JSON.stringify(report.warnings));
  });

  it("a session without its environment refuses new messages, naming why, and says so when read", async () => {
    const session = (await client.beta.sessions.retrieve(ON_LATER.id)) as unknown as { camelrun_needs_action?: { type: string; message: string } };
    assert.equal(session.camelrun_needs_action?.type, "environment_missing");
    assert.match(session.camelrun_needs_action!.message, /without its environment env_011LATER/);
    assert.equal((await client.beta.sessions.retrieve(ON_ARCHIVED.id) as unknown as Record<string, unknown>).camelrun_needs_action, undefined);

    await assert.rejects(
      sendMessage(ON_LATER.id, "are you there?"),
      (err: unknown) =>
        err instanceof Anthropic.BadRequestError &&
        /without its environment env_011LATER/.test(err.message) &&
        /takes no new messages/.test(err.message) &&
        // The SDK's message is the JSON body, quotes escaped.
        /POST \/v1\/_camelrun\/import with session_ids: \[\\?"sesn_011ONLATER/.test(err.message),
    );
    const runs = (await (await fetch(`${workerUrl}/v2/agents/cma_${ON_LATER.id}/runs`, { headers: { authorization: `Bearer ${key}` } })).json()) as { runs: unknown[] };
    assert.equal(runs.runs.length, 0, "no run started");
    // The session with its environment takes messages.
    await sendMessage(ON_ARCHIVED.id, "hello again");
  });

  it("once a later import brings the environment, the session's next message runs under it", async () => {
    laterEnvAvailable = true;
    const again = await importAs({ session_ids: [ON_LATER.id] });
    assert.deepEqual(again.environments.imported, [LATER_ENV.id]);
    assert.deepEqual(again.sessions.skipped, [ON_LATER.id]);
    // Until its next message the agent keeps no network.
    assert.deepEqual((await agentState(ON_LATER.id)).network, { allowedHosts: [] });

    await sendMessage(ON_LATER.id, "now?");
    const state = await agentState(ON_LATER.id);
    assert.ok(state.network === undefined || state.network === null, `unrestricted, as its environment: ${JSON.stringify(state.network)}`);
    assert.equal((await client.beta.sessions.retrieve(ON_LATER.id) as unknown as Record<string, unknown>).camelrun_needs_action, undefined);
  });
});
