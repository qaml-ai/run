/**
 * OpenAI environment templates on the Agents API facade (`/openai/v1/agents/environments/templates`), with the official
 * `openai` SDK against a Worker with camelFS on Cloudflare (lineage Durable Object and R2, no containers):
 *
 * - create, retrieve, update, list and delete, with OpenAI's `EnvironmentTemplate` objects: env values, setup commands
 *   and inline file contents are never returned;
 * - a session with `environment_template_id` gets the template's files (inline and `file_id`) in its workspace, and
 *   its network, with the request's fields over the template's; a broader `network` is a 400;
 * - errors: unknown ids (404 naming the parameter), unknown parameters, skills and plugins, another tenant's template.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import OpenAI, { toFile } from "openai";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-openai-templates";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";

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

async function all<T>(page: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of page) out.push(x);
  return out;
}

type ErrorClass = abstract new (...args: never[]) => InstanceType<typeof OpenAI.APIError>;

describe("environment templates against the Worker", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let tenantKey: string;
  let openai: OpenAI;
  let otherOpenai: OpenAI;

  const v2 = async (path: string) => {
    const res = await fetch(`${workerUrl}${path}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const rejects = (p: Promise<unknown>, cls: ErrorClass, param: string | null, code?: string) =>
    assert.rejects(p, (e: unknown) => {
      assert.ok(e instanceof cls, String(e));
      assert.equal((e.error as { param?: string | null }).param, param, JSON.stringify(e.error));
      if (code) assert.equal((e.error as { code?: string }).code, code, JSON.stringify(e.error));
      return true;
    });

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-openai-templates-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-openai-env-templates-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "",
          CAMELFS_VM_PREWARM: "off",
          DEFAULT_MODEL: "mock/default",
        },
        r2_buckets: [
          { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
          { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
        ],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          ],
        },
        workflows: [
          { name: "oai-templates-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" },
          { name: "oai-templates-automation", binding: "OPENAI_AUTOMATION_WORKFLOW", class_name: "OpenAIAutomationWorkflow" },
        ],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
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
      await new Promise((r) => setTimeout(r, 50));
    }
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "openai-templates", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    const second = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "openai-templates-b", initialCreditsUsd: 1 });
    openai = new OpenAI({ baseURL: `${workerUrl}/openai/v1`, apiKey: tenantKey, maxRetries: 0 });
    otherOpenai = new OpenAI({ baseURL: `${workerUrl}/openai/v1`, apiKey: second.apiKey, maxRetries: 0 });
  });

  after(async () => {
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates, reads, updates, lists and deletes templates without returning confidential values", async () => {
    const templates = openai.beta.agents.environments.templates;
    const secretData = Buffer.from("TOP-SECRET-CONTENTS").toString("base64");
    const raw = await fetch(`${workerUrl}/openai/v1/agents/environments/templates`, {
      method: "POST",
      headers: { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "data tools",
        env: { API_MODE: "secret-mode-value" },
        setup_commands: [{ command: "echo secret-setup-command" }],
        files: [{ type: "inline", path: "/workspace/secret.txt", data: secretData }],
        network: { access: "restricted", allowed_domains: ["example.com"] },
        packages: { npm: [], python: [], system: [] },
      }),
    });
    assert.equal(raw.status, 201);
    const created = (await raw.json()) as Record<string, unknown> & { id: string; created_at: number };
    assert.match(created.id, /^envtpl_[0-9a-f]{32}$/);
    assert.deepEqual(created, {
      id: created.id,
      object: "agent.environment.template",
      capability_directories: [],
      created_at: created.created_at,
      desktop: { enabled: false },
      files: [{ path: "/workspace/secret.txt", size_bytes: 19, type: "inline" }],
      name: "data tools",
      network: { access: "restricted", allowed_domains: ["example.com"] },
      packages: { npm: [], python: [], system: [] },
      plugins: [],
      skills: [],
      updated_at: created.created_at,
    });
    for (const secret of ["secret-mode-value", "secret-setup-command", secretData, "TOP-SECRET"]) {
      assert.ok(!JSON.stringify(created).includes(secret), `${secret} is not returned`);
    }
    assert.deepEqual((await templates.retrieve(created.id)) as object, created);

    const updated = await templates.update(created.id, { name: null, network: null });
    assert.equal(updated.name, null);
    assert.deepEqual(updated.network, { access: "enabled", allowed_domains: [] });
    assert.deepEqual(updated.files, created.files, "omitted fields are kept");
    const second = await templates.create({ name: "second" });
    assert.deepEqual((await all(templates.list())).map((t) => t.id), [second.id, created.id]);
    assert.deepEqual((await all(templates.list({ order: "asc" }))).map((t) => t.id), [created.id, second.id]);
    const page = await templates.list({ limit: 1 });
    assert.deepEqual([page.data.map((t) => t.id), page.has_more], [[second.id], true]);

    // Another tenant cannot see or change them.
    await rejects(otherOpenai.beta.agents.environments.templates.retrieve(created.id), OpenAI.NotFoundError, null, "not_found");
    await rejects(otherOpenai.beta.agents.environments.templates.delete(created.id), OpenAI.NotFoundError, null, "not_found");
    assert.deepEqual(await all(otherOpenai.beta.agents.environments.templates.list()), []);

    // Explicit errors.
    await rejects(templates.create({ skills: [{ type: "skill_reference", skill_id: "skill_1" }] } as never), OpenAI.BadRequestError, "skills", "unsupported_parameter");
    await rejects(templates.create({ bogus: 1 } as never), OpenAI.BadRequestError, "bogus", "unknown_parameter");
    await rejects(templates.create({ files: [{ type: "inline", path: "/tmp/x", data: "" }] }), OpenAI.BadRequestError, "files[0].path");
    await rejects(templates.create({ files: [{ type: "file_id", path: "/workspace/x", file_id: "file-doesNotExist00000000" }] }), OpenAI.NotFoundError, "files[0].file_id", "not_found");
    await rejects(templates.create({ network: { access: "enabled", allowed_domains: ["example.com"] } }), OpenAI.BadRequestError, "network.allowed_domains");
    await rejects(templates.retrieve("envtpl_doesNotExist"), OpenAI.NotFoundError, null, "not_found");

    assert.deepEqual((await templates.delete(second.id)) as object, { id: second.id, deleted: true, object: "agent.environment.template.deleted" });
    await rejects(templates.retrieve(second.id), OpenAI.NotFoundError, null, "not_found");
    await templates.delete(created.id);
  });

  it("a session with environment_template_id gets the template's files and network, the request's fields over them", async () => {
    const agents = openai.beta.agents;
    const orders = await openai.files.create({ file: (await toFile(Buffer.from("id,total\n42,9.50\n"), "orders.csv", { type: "text/csv" })) as never, purpose: "user_data" });
    const template = await agents.environments.templates.create({
      name: "analyst",
      files: [
        { type: "inline", path: "/workspace/readme.txt", data: Buffer.from("hi\n").toString("base64") },
        { type: "file_id", file_id: orders.id, path: "/workspace/data/orders.csv" },
      ],
      network: { access: "restricted", allowed_domains: ["example.com", "*.example.org"] },
    });

    const session = await agents.sessions.create({
      agent: { model: "mock/default" } as never,
      environment: { type: "openai_hosted", environment_template_id: template.id } as never,
    });
    const env = session.environment as unknown as { files: Array<Record<string, unknown>>; network: unknown };
    assert.deepEqual(env.files.map((f) => [f.path, f.size_bytes, f.type]), [["/workspace/readme.txt", 3, "inline"], ["/workspace/data/orders.csv", 17, "file_id"]]);
    assert.deepEqual(env.network, { access: "restricted", allowed_domains: ["example.com", "*.example.org"] });
    const repoId = (await v2(`/v2/agents/oai_${session.id}`)).body.repoId as string;
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=readme.txt`)).body.content, "hi\n");
    assert.equal((await v2(`/v2/repos/${repoId}/files?path=${encodeURIComponent("data/orders.csv")}`)).body.content, "id,total\n42,9.50\n");

    // Given fields replace the template's: files (a list replaces the list) and a narrower network.
    const narrowed = await agents.sessions.create({
      agent: { model: "mock/default" } as never,
      environment: {
        type: "openai_hosted",
        environment_template_id: template.id,
        files: [{ type: "inline", path: "/workspace/own.txt", data: Buffer.from("own").toString("base64") }],
        network: { access: "restricted", allowed_domains: ["api.example.org"] },
      } as never,
    });
    const nenv = narrowed.environment as unknown as { files: Array<Record<string, unknown>>; network: unknown };
    assert.deepEqual(nenv.files.map((f) => f.path), ["/workspace/own.txt"]);
    assert.deepEqual(nenv.network, { access: "restricted", allowed_domains: ["api.example.org"] });

    // A broader network is a 400, and nothing is created.
    const count = (await all(agents.sessions.list())).length;
    for (const network of [{ access: "enabled" }, { access: "restricted", allowed_domains: ["other.com"] }, { access: "restricted", blocked_domains: ["bad.com"] }]) {
      await rejects(
        agents.sessions.create({ agent: { model: "mock/default" } as never, environment: { type: "openai_hosted", environment_template_id: template.id, network } as never }),
        OpenAI.BadRequestError,
        "environment.network",
      );
    }
    assert.equal((await all(agents.sessions.list())).length, count);
    await rejects(
      agents.sessions.create({ agent: { model: "mock/default" } as never, environment: { type: "openai_hosted", environment_template_id: "envtpl_doesNotExist" } as never }),
      OpenAI.NotFoundError,
      "environment.environment_template_id",
      "not_found",
    );
    await rejects(
      otherOpenai.beta.agents.sessions.create({ agent: { model: "mock/default" } as never, environment: { type: "openai_hosted", environment_template_id: template.id } as never }),
      OpenAI.NotFoundError,
      "environment.environment_template_id",
      "not_found",
    );

    // A stored environment from a template without files: its network; with files, a 400 (files go into one session).
    const plain = await agents.environments.templates.create({ network: { access: "disabled" } });
    const stored = await agents.environments.create({ environment: { type: "openai_hosted", environment_template_id: plain.id } as never });
    assert.equal(stored.object, "agent.environment");
    const fromStored = await agents.sessions.create({ agent: { model: "mock/default" } as never, environment: { type: "openai_hosted", environment_id: stored.id } as never });
    assert.deepEqual((fromStored.environment as { network: unknown }).network, { access: "disabled", allowed_domains: [] });
    await rejects(
      agents.environments.create({ environment: { type: "openai_hosted", environment_template_id: template.id } as never }),
      OpenAI.BadRequestError,
      "environment.environment_template_id",
      "unsupported_parameter",
    );

    // An automation keeps the template id (each fire uses the template as it is then).
    const auto = await agents.automations.create({
      name: "templated",
      type: "once",
      run_at: Math.floor(Date.now() / 1000) + 3600,
      target: {
        type: "new_session",
        agent: { model: "mock/default" } as never,
        environment: { type: "openai_hosted", environment_template_id: template.id } as never,
        input: [{ role: "user", content: [{ type: "input_text", text: "Report." }] }] as never,
      },
    });
    assert.equal((auto.target as { environment: { environment_template_id: string | null } }).environment.environment_template_id, template.id);
    await agents.automations.delete(auto.id);
    await rejects(
      agents.automations.create({
        name: "bad",
        type: "once",
        run_at: Math.floor(Date.now() / 1000) + 3600,
        target: {
          type: "new_session",
          agent: { model: "mock/default" } as never,
          environment: { type: "openai_hosted", environment_template_id: "envtpl_doesNotExist" } as never,
          input: [{ role: "user", content: [{ type: "input_text", text: "Report." }] }] as never,
        },
      }),
      OpenAI.BadRequestError,
      "target.environment.environment_template_id",
    );
  });
});
