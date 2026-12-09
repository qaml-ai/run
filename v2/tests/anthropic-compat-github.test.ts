/**
 * Claude Managed Agents `github_repository` session resources with the official `@anthropic-ai/sdk` 1.14.0, against a
 * Worker with camelFS on Cloudflare (lineage Durable Object and R2, no containers): the vendor's resource shapes and
 * refusals, the token sealed and never shown (session, resources, events, the native agent, logs), the sandbox given a
 * placeholder binding, rotation, deletion, and a clone that fails (no sandbox here) as a vendor-shaped `session.error`
 * while the turn goes on. The clone and push themselves run in a real sandbox in tests/camelfs-outbound-container.test.ts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-anthropic-github";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const GH_TOKEN = "ghp_SESSIONtoken000111222333444555666aaa";
const GH_TOKEN_2 = "github_pat_ROTATED777888999_bbbcccddd";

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

async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function noSecret(what: string, value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const t of [GH_TOKEN, GH_TOKEN_2]) assert.ok(!text.includes(t), `${what} holds the GitHub token`);
}

describe("Managed Agents github_repository resources with the official Anthropic SDK", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let client: Anthropic;
  let tenantKey: string;
  let tenantId: string;
  let agentId: string;
  let envId: string;
  const logs: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  const native = async (sessionId: string) => {
    // Bindings (placeholders) are stripped from every tenant read; the operator's admin read shows them.
    const tenantView = await (await fetch(`${workerUrl}/v2/agents/cma_${sessionId}`, { headers: { authorization: `Bearer ${tenantKey}` } })).text();
    assert.ok(!tenantView.includes("camelrun_ph_"), "no placeholder in a tenant read");
    const text = await (await fetch(`${workerUrl}/v2/agents/cma_${sessionId}`, { headers: { "x-admin-key": ADMIN_SECRET, "x-tenant-id": tenantId } })).text();
    return { text: `${tenantView}\n${text}`, body: JSON.parse(text) as { instructions?: string; egressSecrets?: Array<{ name: string; placeholder: string; facade: string; credentialId: string; kind?: string; ghEnv?: boolean }> } };
  };

  before(async () => {
    for (const [stream, real] of [[process.stdout, realStdout], [process.stderr, realStderr]] as const) {
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
        return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
    }
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-github-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-github-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { DURABLE_TASK_ENGINE: "cloudflare_workflows", ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "", DEFAULT_MODEL: "mock/default" },
        workflows: [{ name: "cma-github-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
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
    const tenant = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "anthropic-github", initialCreditsUsd: 5 });
    tenantKey = tenant.apiKey;
    tenantId = tenant.tenantId;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: tenantKey, maxRetries: 0 });
    envId = (await client.beta.environments.create({ name: "repos" })).id;
    agentId = (await client.beta.agents.create({ name: "Coder", model: "mock/echo", tools: [{ type: "agent_toolset_20260401" }] })).id;
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("refuses what Managed Agents refuses, before a session exists", async () => {
    const bad = async (resource: Record<string, unknown>, re: RegExp) => {
      const err = await client.beta.sessions.create({ agent: agentId, environment_id: envId, resources: [resource as never] }).catch((e: unknown) => e);
      assert.ok(err instanceof Anthropic.BadRequestError, String(err));
      assert.equal((err.error as { error?: { type?: string } }).error?.type, "invalid_request_error");
      assert.match(err.message, re);
    };
    await bad({ type: "github_repository", url: "git@github.com:org/repo.git" }, /https:\/\/github\.com\/<owner>\/<repo>/);
    await bad({ type: "github_repository", url: "https://github.com/org/repo.git" }, /without a \.git suffix/);
    await bad({ type: "github_repository", url: "https://gitlab.com/org/repo" }, /github\.com/);
    await bad({ type: "github_repository", url: "https://github.com/org/repo", mount_path: "/etc/repo" }, /mount_path: must be a directory under \/workspace/);
    await bad({ type: "github_repository", url: "https://github.com/org/repo", checkout: { type: "commit", sha: "nothex" } }, /checkout\.sha/);
    await bad({ type: "github_repository", url: "https://github.com/org/repo", authorization_token: "" }, /authorization_token/);
    const two = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [{ type: "github_repository", url: "https://github.com/a/x" }, { type: "github_repository", url: "https://github.com/b/x" }],
    }).catch((e: unknown) => e);
    assert.ok(two instanceof Anthropic.BadRequestError);
    assert.match(two.message, /overlaps/);
    // Repositories are attached when the session is created, as at Anthropic.
    const s = await client.beta.sessions.create({ agent: agentId, environment_id: envId });
    const add = await fetch(`${workerUrl}/anthropic/v1/sessions/${s.id}/resources`, {
      method: "POST",
      headers: { "x-api-key": tenantKey, "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01", "content-type": "application/json" },
      body: JSON.stringify({ type: "github_repository", url: "https://github.com/org/repo" }),
    });
    assert.equal(add.status, 400);
    assert.match(await add.text(), /only be attached when the session is created/);
  });

  it("mounts a repository with the vendor's shapes, the token sealed and the sandbox given only a placeholder", async () => {
    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [
        { type: "github_repository", url: "https://github.com/org/app", authorization_token: GH_TOKEN, checkout: { type: "branch", name: "main" } },
        { type: "github_repository", url: "https://github.com/org/lib", mount_path: "/workspace/deps/lib" },
      ],
    });
    noSecret("session create", session);
    const [app, lib] = session.resources as Array<Anthropic.Beta.Sessions.BetaManagedAgentsGitHubRepositoryResource>;
    assert.match(app!.id, /^sesrsc_01/);
    assert.deepEqual(Object.keys(app!).sort(), ["checkout", "created_at", "id", "mount_path", "type", "updated_at", "url"]);
    assert.equal(app!.type, "github_repository");
    assert.equal(app!.url, "https://github.com/org/app");
    assert.equal(app!.mount_path, "/workspace/app");
    assert.deepEqual(app!.checkout, { name: "main", type: "branch" });
    assert.equal(lib!.mount_path, "/workspace/deps/lib");
    assert.equal(lib!.checkout, null);

    // resources.list / retrieve: the same objects, no token.
    const listed = await client.beta.sessions.resources.list(session.id);
    assert.deepEqual(listed.data.map((r) => (r as { id: string }).id), [app!.id, lib!.id]);
    const got = await client.beta.sessions.resources.retrieve(app!.id, { session_id: session.id });
    assert.deepEqual(got, app);
    noSecret("resources", listed.data);

    // The native agent: one binding per repository (a placeholder, never the token), and the repositories in its
    // instructions.
    const n = await native(session.id);
    noSecret("native agent", n.text);
    const bindings = (n.body.egressSecrets ?? []).filter((b) => b.kind === "github");
    assert.deepEqual(bindings.map((b) => b.credentialId).sort(), [app!.id, lib!.id].sort());
    for (const b of bindings) {
      assert.equal(b.name, `CMA_GITHUB_TOKEN_${b.credentialId.slice("sesrsc_".length)}`);
      assert.match(b.placeholder, /^camelrun_ph_[A-Za-z0-9_-]{43}$/);
    }
    // The first repository with a token (app; lib has none) also fills GH_TOKEN/GITHUB_TOKEN, so gh works.
    assert.deepEqual(bindings.filter((b) => b.ghEnv).map((b) => b.credentialId), [app!.id]);
    assert.match(n.body.instructions ?? "", /gh pr create/);
    assert.match(n.body.instructions ?? "", /https:\/\/github\.com\/org\/app at \/workspace\/app \(branch main\)/);

    // A turn: the clone cannot run here (no sandbox), which is a session.error with the vendor's repository error
    // shape, retry_status retrying; the turn still runs and ends.
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
    const events = await waitFor("the turn to end", async () => {
      const all = (await client.beta.sessions.events.list(session.id, { limit: 1000 })).data;
      return all.some((e) => e.type === "session.status_idle") ? all : undefined;
    });
    const errors = events.filter((e) => e.type === "session.error") as Array<Anthropic.Beta.Sessions.BetaManagedAgentsSessionErrorEvent>;
    assert.equal(errors.length, 2, JSON.stringify(events).slice(0, 3000));
    for (const e of errors) {
      const err = e.error as { type: string; message: string; repository_url: string | null; retry_status: { type: string } };
      assert.equal(err.type, "repository_clone_error");
      assert.deepEqual(err.retry_status, { type: "retrying" });
      assert.ok(["https://github.com/org/app", "https://github.com/org/lib"].includes(err.repository_url!));
      assert.match(err.message, /^Cloning https:\/\/github\.com\/org\/(app|lib) into \/workspace\//);
    }
    const idle = events.filter((e) => e.type === "session.status_idle").at(-1) as { stop_reason?: { type: string } };
    assert.equal(idle.stop_reason?.type, "end_turn", "the session keeps running without the repository");
    assert.ok(events.some((e) => e.type === "agent.message"));
    noSecret("events", events);

    // Rotation: POST …/resources/{id} with authorization_token answers the resource (no token), updated_at moves.
    await new Promise((r) => setTimeout(r, 5));
    const rotated = await client.beta.sessions.resources.update(app!.id, { session_id: session.id, authorization_token: GH_TOKEN_2 });
    noSecret("rotation", rotated);
    assert.equal((rotated as { id: string }).id, app!.id);
    assert.equal(rotated.type, "github_repository");
    assert.ok(Date.parse((rotated as { updated_at: string }).updated_at) > Date.parse(app!.updated_at));
    // A resource made without a token can be given one.
    await client.beta.sessions.resources.update(lib!.id, { session_id: session.id, authorization_token: GH_TOKEN });
    // The binding is unchanged: the gateway reads the new token on its next request.
    const after = (await native(session.id)).body.egressSecrets ?? [];
    assert.deepEqual(after.map((b) => b.placeholder).sort(), bindings.map((b) => b.placeholder).sort());
    const missing = await client.beta.sessions.resources.update(app!.id, { session_id: session.id } as never).catch((e: unknown) => e);
    assert.ok(missing instanceof Anthropic.BadRequestError);
    const extra = await client.beta.sessions.resources.update(app!.id, { session_id: session.id, authorization_token: "x", url: "https://github.com/o/r" } as never).catch((e: unknown) => e);
    assert.ok(extra instanceof Anthropic.BadRequestError);
    assert.match(extra.message, /unknown field \\?"url/);

    // Delete: the vendor's confirmation; the resource is gone from the session.
    const del = await client.beta.sessions.resources.delete(lib!.id, { session_id: session.id });
    assert.deepEqual(del, { id: lib!.id, type: "session_resource_deleted" });
    assert.deepEqual((await client.beta.sessions.resources.list(session.id)).data.map((r) => (r as { id: string }).id), [app!.id]);

    noSecret("session retrieve", await client.beta.sessions.retrieve(session.id));
    noSecret("native agent after", (await native(session.id)).text);
  });

  it("logs a repository the environment's network cannot reach once, without trying it", async () => {
    const limited = await client.beta.environments.create({ name: "no-github", config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.notion.com"] } } as never });
    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: limited.id,
      resources: [{ type: "github_repository", url: "https://github.com/org/app", authorization_token: GH_TOKEN }],
    });
    const turn = async () => {
      const before = (await client.beta.sessions.events.list(session.id, { limit: 1000 })).data.length;
      await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] });
      return waitFor("idle", async () => {
        const all = (await client.beta.sessions.events.list(session.id, { limit: 1000 })).data;
        const fresh = all.slice(before);
        return fresh.some((e) => e.type === "session.status_idle") ? fresh : undefined;
      });
    };
    const first = await turn();
    const errs = first.filter((e) => e.type === "session.error") as Array<{ error: { type: string; message: string } }>;
    assert.equal(errs.length, 1);
    assert.equal(errs[0]!.error.type, "repository_clone_error");
    assert.match(errs[0]!.error.message, /does not let the sandbox reach github\.com/);
    const second = await turn();
    assert.equal(second.filter((e) => e.type === "session.error").length, 0, "logged once");
  });

  it("refuses a rotation once the session is archived (its tokens are deleted), and deletes the session", async () => {
    const session = await client.beta.sessions.create({
      agent: agentId,
      environment_id: envId,
      resources: [{ type: "github_repository", url: "https://github.com/org/app", authorization_token: GH_TOKEN }],
    });
    await client.beta.sessions.archive(session.id);
    const rot = await client.beta.sessions.resources.update((session.resources[0] as { id: string }).id, { session_id: session.id, authorization_token: GH_TOKEN_2 }).catch((e: unknown) => e);
    assert.ok(rot instanceof Anthropic.BadRequestError, "an archived session's token is not rotated");
    assert.deepEqual(await client.beta.sessions.delete(session.id), { id: session.id, type: "session_deleted" });
  });

  it("native /v2 agents attach repositories with githubRepos, through the same core (lib/github-repos.ts)", async () => {
    const h = { authorization: `Bearer ${tenantKey}`, "content-type": "application/json" };
    const put = (key: string, body: unknown) => fetch(`${workerUrl}/v2/agents/${key}`, { method: "PUT", headers: h, body: JSON.stringify(body) });
    // The tenant's read never holds a binding (placeholders are the sandbox's alone, lib/redact.ts); the bindings are
    // read as an operator.
    const get = async (key: string) => {
      const text = await (await fetch(`${workerUrl}/v2/agents/${key}`, { headers: h })).text();
      const body = JSON.parse(text) as { instructions?: string; githubRepos?: Array<Record<string, unknown>>; egressSecrets?: unknown };
      assert.equal(body.egressSecrets, undefined, "no bindings in a tenant read");
      const op = await (await fetch(`${workerUrl}/v2/agents/${key}`, { headers: { "x-admin-key": ADMIN_SECRET, "x-tenant-id": tenantId } })).json() as { egressSecrets?: Array<{ placeholder: string; credentialId: string; kind?: string }> };
      return { text, body: { ...body, egressSecrets: op.egressSecrets } };
    };
    const bad = await put("native-bad", { model: "mock/echo", githubRepos: [{ url: "git@github.com:org/app.git" }] });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /githubRepos\[0\]\.url/);

    // Definitions cannot seal a token: refused.
    const def = await fetch(`${workerUrl}/v2/definitions/with-repo`, { method: "PUT", headers: h, body: JSON.stringify({ model: "mock/echo", githubRepos: [{ url: "https://github.com/org/app", token: GH_TOKEN }] }) });
    assert.equal(def.status, 400);
    noSecret("definition refusal", await def.text());

    const created = await put("native-coder", { model: "mock/echo", builtins: ["bash"], instructions: "Fix bugs.", githubRepos: [{ url: "https://github.com/org/app", token: GH_TOKEN }] });
    assert.ok(created.ok, await created.clone().text());
    noSecret("native upsert", await created.text());
    const a = await get("native-coder");
    noSecret("native agent", a.text);
    assert.equal(a.body.githubRepos?.length, 1);
    const repo = a.body.githubRepos![0]!;
    assert.deepEqual({ url: repo.url, mountPath: repo.mountPath, checkout: repo.checkout, hasToken: repo.hasToken }, { url: "https://github.com/org/app", mountPath: "/workspace/app", checkout: null, hasToken: true });
    const binding = a.body.egressSecrets!.find((b) => b.kind === "github")!;
    assert.equal(binding.credentialId, repo.id);
    assert.equal((binding as { ghEnv?: boolean }).ghEnv, true, "native agents get GH_TOKEN/GITHUB_TOKEN too");
    assert.match(a.body.instructions ?? "", /Fix bugs\./);

    // Saved again (a rotated token): the same repo and placeholder.
    assert.ok((await put("native-coder", { githubRepos: [{ url: "https://github.com/org/app", token: GH_TOKEN_2 }] })).ok);
    const b = await get("native-coder");
    noSecret("native agent after rotation", b.text);
    assert.equal(b.body.githubRepos![0]!.id, repo.id);
    assert.equal(b.body.egressSecrets!.find((x) => x.kind === "github")!.placeholder, binding.placeholder);

    // A run clones first; no sandbox here, so the clone fails as a run warning and the run goes on.
    const run = await (await fetch(`${workerUrl}/v2/agents/native-coder/runs`, { method: "POST", headers: h, body: JSON.stringify({ prompt: "hi", wait: true }) })).json() as { id: string; status: string };
    const warning = await waitFor("github_clone_failed", async () => {
      const text = await (await fetch(`${workerUrl}/v2/agents/native-coder/events?after=0&runId=${run.id}`, { headers: h })).text();
      return text.includes("github_clone_failed") ? text : undefined;
    });
    noSecret("run events", warning);
    assert.match(warning, /repository_clone_error/);

    // A fork does not share the source's sealed tokens.
    const fork = await fetch(`${workerUrl}/v2/agents/native-coder/fork`, { method: "POST", headers: h, body: JSON.stringify({ key: "native-coder-fork" }) });
    if (fork.ok) {
      const f = await get("native-coder-fork");
      noSecret("fork", f.text);
      assert.equal(f.body.githubRepos, undefined);
      assert.equal((f.body.egressSecrets ?? []).filter((x) => x.kind === "github").length, 0);
    } else {
      assert.fail(`fork failed: ${fork.status} ${await fork.text()}`);
    }

    // Detached: the binding leaves the sandbox.
    assert.ok((await put("native-coder", { githubRepos: null })).ok);
    const c = await get("native-coder");
    assert.equal(c.body.githubRepos, undefined);
    assert.equal((c.body.egressSecrets ?? []).filter((x) => x.kind === "github").length, 0);
  });

  it("never logs a GitHub token", () => {
    noSecret("logs", logs.join(""));
  });
});
