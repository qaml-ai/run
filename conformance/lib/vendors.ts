/**
 * What the run needs to know per vendor: the client, the live objects ("fixtures") a case's placeholder ids stand
 * for, and how to make a session produce events for a stream case.
 *
 * Substitution. The vendor tests were written for a mock server that accepts any id, so their ids are examples
 * (`agent_011CZkYpogX7uDKUyvBTophP`) or the parameter's name (`agent_id`). Before a case runs, each such id is
 * replaced by a live object of the right kind, created for that case alone (fresh objects per case, so `delete` and
 * `archive` never disturb another case). Castiron (OpenAI) also fills format-bearing strings with the field's name
 * (`mcp_server_url: 'mcp_server_url'`, `timezone: 'x'`); those are replaced by a valid value of the format, which the
 * real API needs as much as camelRun does. Every substitution is listed with the case's result.
 */
import { createHash } from "node:crypto";
import Anthropic, { toFile as anthropicToFile } from "@anthropic-ai/sdk";
import OpenAI, { toFile as openaiToFile } from "openai";
import type { LocalWorker } from "./worker.ts";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Client = Record<string, unknown>;

export class Fixtures {
  private made = new Map<string, Promise<string>>();
  readonly client: Client;
  readonly worker: LocalWorker;
  private recipes: Record<string, (fx: Fixtures) => Promise<string>>;
  constructor(client: Client, worker: LocalWorker, recipes: Record<string, (fx: Fixtures) => Promise<string>>) {
    this.client = client;
    this.worker = worker;
    this.recipes = recipes;
  }
  get(kind: string): Promise<string> {
    let p = this.made.get(kind);
    if (!p) {
      const recipe = this.recipes[kind];
      p = recipe
        ? recipe(this).catch((err: unknown) => {
            throw new FixtureError(kind, err);
          })
        : Promise.reject(new FixtureError(kind, new Error("no recipe")));
      this.made.set(kind, p);
    }
    return p;
  }
}

export class FixtureError extends Error {
  readonly kind: string;
  constructor(kind: string, cause: unknown) {
    super(`fixture ${kind} could not be made: ${describeError(cause)}`, { cause });
    this.kind = kind;
  }
}

export function describeError(err: unknown): string {
  if (err instanceof Anthropic.APIError || err instanceof OpenAI.APIError) {
    const body = (err as { error?: unknown }).error as Record<string, unknown> | undefined;
    const inner = (body?.error ?? body) as Record<string, unknown> | undefined;
    const type = inner?.type ?? inner?.code ?? "";
    const msg = typeof inner?.message === "string" ? inner.message : err.message;
    return normalize(`${err.status ?? "network"}${type ? ` ${String(type)}` : ""}: ${msg}`);
  }
  if (err instanceof FixtureError) return err.message;
  return normalize(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
}

/** Ids, request ids and ports out of a reason, so results.json only changes when behavior does. */
export function normalize(s: string): string {
  return s
    .replace(/req_cr_[A-Za-z0-9_-]+/g, "<request_id>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
    .replace(/\b(?:[a-z]+_)+[A-Za-z0-9]{12,}\b/g, "<id>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>")
    .slice(0, 400);
}

export const DROP = Symbol("drop");

async function waitFor(done: () => Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

export interface Adapter {
  makeClient(w: LocalWorker): Client;
  /** Exact placeholder string → fixture kind (anywhere but a `type` field). */
  values: Record<string, string>;
  /** Placeholders that are fixtures only as a positional argument. */
  positional: Record<string, string>;
  /** Keys whose string or string[] value always names a fixture of that kind. */
  keys: Record<string, string>;
  /**
   * Field-name placeholders: key → (value) → a valid value of the field's format, `DROP` to leave the field out (a
   * cursor no request has returned), or undefined to keep it.
   */
  formats: Record<string, (v: string | number) => Json | typeof DROP | undefined>;
  /** The fixture kind a case needs where the default kind would not do (an OAuth credential for an OAuth update). */
  kindFor?(method: string, argsJson: string, kind: string): string;
  /** A file the case uploads, when its example file is not one the API accepts (a skill needs its SKILL.md). */
  fileFor?(method: string, name: string): { content: string; name: string } | undefined;
  recipes: Record<string, (fx: Fixtures) => Promise<string>>;
  /**
   * A list case's method → the fixture to make first, so the list has an item of its own to decode (a fresh memory
   * store lists no memories, and an empty page checks nothing).
   */
  prime: Record<string, string>;
  /** Make the session behind a stream case produce events (after the stream is open). */
  kick(fx: Fixtures, args: unknown[]): Promise<void>;
  /** The vendor's `toFile`. */
  file(content: string, name: string): Promise<unknown>;
  /** The terminal event of a turn on this vendor's stream. */
  isTerminal(ev: Record<string, unknown>): boolean;
}

const sdk = (c: Client) => c as unknown as { beta: Record<string, any> };
const MEMORY_CONTENT = "conformance";
const MEMORY_SHA256 = createHash("sha256").update(MEMORY_CONTENT).digest("hex");
const SKILL_MD = "---\nname: conformance-skill\ndescription: A skill the conformance suite uploads.\n---\n\nSay hello.\n";

const anthropic: Adapter = {
  makeClient: (w) => new Anthropic({ baseURL: `${w.origin}/anthropic`, apiKey: w.tenantKey, maxRetries: 0, timeout: 30_000 }) as unknown as Client,
  values: {
    agent_011CZkYpogX7uDKUyvBTophP: "agent",
    agent_id: "agent",
    agent_011CZkYqphY8vELVzwCUpqiQ: "agent2",
    wrkspc_011CZkZaBF1tNoB5wlCeusgy: "workspace",
    env_011CZkZ9X2dpNyB7HsEFoRfW: "environment",
    sesn_011CZkZAtmR3yMPDzynEDxu7: "session",
    session_id: "session",
    scope_id: "session",
    sesrsc_011CZkZBJq5dWxk9fVLNcPht: "session_resource",
    sthr_011CZkZVWa6oJjw1rgXZpnBt: "thread",
    vlt_011CZkZDLs7fYzm1hXNPeRjv: "vault",
    vcrd_011CZkZEMt8gZan2iYPQfSkw: "credential",
    file_011CNha8iCJcU1wXNR6q4V8w: "file",
    file_id: "file",
    depl_011CZkZcDH3vPqd7xnEfwTai: "deployment",
    deployment_id: "deployment",
    deployment_run_id: "deployment_run",
    dream_id: "dream",
    work_id: "work",
    memory_store_id: "memory_store",
    memory_id: "memory",
    memory_version_id: "memory_version",
    skill_id: "skill",
    tunnel_id: "tunnel",
    certificate_id: "certificate",
  },
  positional: { version: "skill_version" },
  keys: { vault_ids: "vault", memory_store_id: "memory_store", workspace_id: "workspace" },
  formats: {
    model: (v) => (v === "string" || v === "model" || v === "x" ? "claude-sonnet-5-5" : undefined),
    limit: (v) => (v === 0 ? 20 : undefined),
    page: (v) => (v === "page" ? DROP : undefined),
    version: (v) => (v === 0 ? 1 : undefined),
    source: (v) => (v === "source" ? "custom" : undefined),
    agent_version: (v) => (v === 0 ? 1 : undefined),
    path_prefix: (v) => (v === "path_prefix" ? "/" : undefined),
    // A precondition on the fixture memory's content: its real hash, so the call can succeed.
    expected_content_sha256: (v) => (typeof v === "string" ? MEMORY_SHA256 : undefined),
    content_sha256: (v) => (typeof v === "string" ? MEMORY_SHA256 : undefined),
    // The SDK's own docs: "Must be in the future". The example date is not.
    expires_at: (v) => (typeof v === "string" && Date.parse(v) < Date.now() ? "2030-01-01T00:00:00Z" : undefined),
  },
  prime: {
    "beta.agents.list": "agent",
    "beta.environments.list": "environment",
    "beta.sessions.list": "session",
    "beta.sessions.events.list": "session_turn",
    "beta.sessions.threads.events.list": "session_turn",
    "beta.sessions.resources.list": "session_resource",
    "beta.vaults.list": "vault",
    "beta.vaults.credentials.list": "credential",
    "beta.memoryStores.list": "memory_store",
    "beta.memoryStores.memories.list": "memory",
    "beta.memoryStores.memoryVersions.list": "memory",
    "beta.skills.list": "skill",
    "beta.skills.versions.list": "skill",
    "beta.files.list": "file",
    "beta.deployments.list": "deployment",
    "beta.deploymentRuns.list": "deployment_run",
    "beta.dreams.list": "dream",
  },
  kindFor: (method, argsJson, kind) => {
    if (kind === "credential" && (method.endsWith(".mcpOAuthValidate") || argsJson.includes('"mcp_oauth"'))) return "oauth_credential";
    // Only a github_repository resource takes a new authorization_token, and it is attached when the session is made.
    if (method === "beta.sessions.resources.update" && kind === "session_resource") return "github_resource";
    if (method === "beta.sessions.resources.update" && kind === "session") return "github_session";
    // Deleting a version, not the skill's only one.
    if (method === "beta.skills.versions.delete" && kind === "skill_version") return "older_skill_version";
    // Only files written by an agent to /mnt/session/outputs/ are downloadable (at Anthropic too).
    if (method === "beta.files.download" && kind === "file") return "output_file";
    // Archiving a thread needs a child thread (the primary thread cannot be archived, at Anthropic too).
    if (method === "beta.sessions.threads.archive" && kind === "session") return "multiagent_session";
    if (method === "beta.sessions.threads.archive" && kind === "thread") return "child_thread";
    // Archiving a dream requires a terminal status (completed/failed/canceled); canceling requires pending/running/canceled.
    if (method === "beta.dreams.archive" && kind === "dream") return "completed_dream";
    if (method === "beta.dreams.cancel" && kind === "dream") return "cancelable_dream";
    return kind;
  },
  fileFor: (method, name) => (method.startsWith("beta.skills.") && !name.endsWith("SKILL.md") ? { content: SKILL_MD, name: "conformance-skill/SKILL.md" } : undefined),
  recipes: {
    workspace: async (fx) => fx.worker.workspaceId || Promise.reject(new Error("/v2/me has no anthropicWorkspaceId")),
    agent: async (fx) => (await sdk(fx.client).beta.agents.create({ name: "conformance", model: "claude-sonnet-5-5" })).id,
    agent2: async (fx) => (await sdk(fx.client).beta.agents.create({ name: "conformance-2", model: "claude-sonnet-5-5" })).id,
    environment: async (fx) => (await sdk(fx.client).beta.environments.create({ name: `conformance-${Math.random().toString(36).slice(2, 8)}`, config: { type: "cloud" } })).id,
    session: async (fx) => (await sdk(fx.client).beta.sessions.create({ agent: await fx.get("agent"), environment_id: await fx.get("environment") })).id,
    session_turn: async (fx) => {
      const session = await fx.get("session");
      await sdk(fx.client).beta.sessions.events.send(session, { events: [{ type: "user.message", content: [{ type: "text", text: "Say done." }] }] });
      await waitFor(async () => (await sdk(fx.client).beta.sessions.retrieve(session)).status === "idle", "the session to go idle after a user message");
      return session;
    },
    file: async (fx) => (await sdk(fx.client).beta.files.upload({ file: await anthropicToFile(Buffer.from("conformance\n"), "notes.txt") })).id,
    output_file: async (fx) => {
      const agent = (await sdk(fx.client).beta.agents.create({ name: "conformance-writer", model: "claude-sonnet-5-5", tools: [{ type: "agent_toolset_20260401" }] })).id;
      const session = (await sdk(fx.client).beta.sessions.create({ agent, environment_id: await fx.get("environment") })).id;
      await sdk(fx.client).beta.sessions.events.send(session, {
        events: [{ type: "user.message", content: [{ type: "text", text: '[CALL:write {"path":"/mnt/session/outputs/conformance.txt","content":"conformance output\\n"}]' }] }],
      });
      await waitFor(async () => (await sdk(fx.client).beta.sessions.retrieve(session)).status === "idle", "the session to go idle after writing an output file");
      const page = await sdk(fx.client).beta.files.list({ scope_id: session });
      const id = page.data?.find((f: { downloadable?: boolean }) => f.downloadable)?.id;
      if (!id) throw new Error("the session lists no downloadable output file");
      return id;
    },
    session_resource: async (fx) => (await sdk(fx.client).beta.sessions.resources.add(await fx.get("session"), { type: "file", file_id: await fx.get("file") })).id,
    thread: async (fx) => {
      const page = await sdk(fx.client).beta.sessions.threads.list(await fx.get("session"));
      const id = page.data?.[0]?.id;
      if (!id) throw new Error("the session lists no thread");
      return id;
    },
    multiagent_session: async (fx) => {
      const worker = (await sdk(fx.client).beta.agents.create({ name: "conformance-worker", model: "claude-sonnet-5-5" })).id;
      const lead = (
        await sdk(fx.client).beta.agents.create({
          name: "conformance-lead",
          model: "claude-sonnet-5-5",
          multiagent: { type: "multiagent_20261001", subagents: { type: "enabled", predefined_agents: [worker] }, workflows: { type: "disabled" } },
        })
      ).id;
      const session = (await sdk(fx.client).beta.sessions.create({ agent: lead, environment_id: await fx.get("environment") })).id;
      const slug = `cma_${session}_a0`;
      await sdk(fx.client).beta.sessions.events.send(session, {
        events: [{ type: "user.message", content: [{ type: "text", text: `[CALL:delegate {"definition":"${slug}","prompt":"Reply with done."}]` }] }],
      });
      await waitFor(async () => (await sdk(fx.client).beta.sessions.retrieve(session)).status === "idle", "the multiagent session to go idle after delegating");
      return session;
    },
    child_thread: async (fx) => {
      const page = await sdk(fx.client).beta.sessions.threads.list(await fx.get("multiagent_session"));
      const id = page.data?.find((t: { parent_thread_id?: string | null }) => t.parent_thread_id !== null)?.id;
      if (!id) throw new Error("the multiagent session lists no child thread");
      return id;
    },
    vault: async (fx) => (await sdk(fx.client).beta.vaults.create({ display_name: "conformance" })).id,
    credential: async (fx) =>
      (await sdk(fx.client).beta.vaults.credentials.create(await fx.get("vault"), { auth: { type: "static_bearer", token: "conformance-token", mcp_server_url: "https://mcp.example.com/sse" } })).id,
    oauth_credential: async (fx) =>
      (
        await sdk(fx.client).beta.vaults.credentials.create(await fx.get("vault"), {
          auth: {
            type: "mcp_oauth",
            mcp_server_url: "https://mcp.example.com/sse",
            access_token: "conformance-access",
            expires_at: "2030-01-01T00:00:00Z",
            refresh: {
              refresh_token: "conformance-refresh",
              client_id: "conformance",
              token_endpoint: "https://auth.example.com/oauth/token",
              token_endpoint_auth: { type: "client_secret_basic", client_secret: "conformance-secret" },
            },
          },
        })
      ).id,
    github_session: async (fx) =>
      (
        await sdk(fx.client).beta.sessions.create({
          agent: await fx.get("agent"),
          environment_id: await fx.get("environment"),
          resources: [{ type: "github_repository", url: "https://github.com/octocat/Hello-World", authorization_token: "ghp_conformance" }],
        })
      ).id,
    github_resource: async (fx) => {
      const page = await sdk(fx.client).beta.sessions.resources.list(await fx.get("github_session"));
      const id = page.data?.find((r: { type?: string }) => r.type === "github_repository")?.id;
      if (!id) throw new Error("the session lists no github_repository resource");
      return id;
    },
    memory_store: async (fx) => (await sdk(fx.client).beta.memoryStores.create({ name: "conformance" })).id,
    memory: async (fx) => (await sdk(fx.client).beta.memoryStores.memories.create(await fx.get("memory_store"), { path: "/notes.md", content: MEMORY_CONTENT })).id,
    memory_version: async (fx) => {
      await fx.get("memory");
      const page = await sdk(fx.client).beta.memoryStores.memoryVersions.list(await fx.get("memory_store"));
      const id = page.data?.[0]?.id;
      if (!id) throw new Error("the memory store lists no memory version");
      return id;
    },
    skill: async (fx) => (await sdk(fx.client).beta.skills.create({ display_name: "conformance", files: [await anthropicToFile(Buffer.from(SKILL_MD), "conformance-skill/SKILL.md")] })).id,
    skill_version: async (fx) => {
      const skill = await sdk(fx.client).beta.skills.retrieve(await fx.get("skill"));
      if (!skill.latest_version_id) throw new Error("the skill has no latest_version_id");
      return String(skill.latest_version_id);
    },
    older_skill_version: async (fx) => {
      const older = await fx.get("skill_version");
      await sdk(fx.client).beta.skills.versions.create(await fx.get("skill"), { files: [await anthropicToFile(Buffer.from(SKILL_MD + "\nAgain.\n"), "conformance-skill/SKILL.md")] });
      return older;
    },
    deployment: async (fx) =>
      (
        await sdk(fx.client).beta.deployments.create({
          name: "conformance",
          agent: { type: "agent", id: await fx.get("agent") },
          environment_id: await fx.get("environment"),
          initial_events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }],
        })
      ).id,
    deployment_run: async (fx) => {
      const run = await sdk(fx.client).beta.deployments.run(await fx.get("deployment"));
      if (!run?.id) throw new Error("deployments.run returned no id");
      return run.id;
    },
    dream: async (fx) => (await sdk(fx.client).beta.dreams.create({ inputs: [{ type: "memory_store", memory_store_id: await fx.get("memory_store") }], model: "claude-sonnet-5-5" })).id,
    completed_dream: async (fx) => {
      const id = (await sdk(fx.client).beta.dreams.create({ inputs: [{ type: "memory_store", memory_store_id: await fx.get("memory_store") }], model: "claude-sonnet-5-5" })).id;
      await waitFor(async () => ["completed", "failed", "canceled"].includes((await sdk(fx.client).beta.dreams.retrieve(id)).status), "the dream to finish before archiving");
      return id;
    },
    cancelable_dream: async (fx) => {
      await fx.get("memory");
      return (
        await sdk(fx.client).beta.dreams.create({
          inputs: [{ type: "memory_store", memory_store_id: await fx.get("memory_store") }],
          model: "claude-sonnet-5-5",
          instructions: "[DELAY:1500]",
        })
      ).id;
    },
    work: async (fx) => {
      const env = await sdk(fx.client).beta.environments.create({ name: `conformance-self-hosted-${Math.random().toString(36).slice(2, 8)}`, config: { type: "self_hosted" } });
      const agent = await fx.get("agent");
      const session = await sdk(fx.client).beta.sessions.create({ agent, environment_id: env.id });
      await sdk(fx.client).beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
      const work = await sdk(fx.client).beta.environments.work.poll(env.id);
      if (!work?.id) throw new Error("environments.work.poll returned no work");
      return work.id;
    },
    tunnel: async (fx) => (await sdk(fx.client).beta.tunnels.create({})).id,
    certificate: async (fx) => {
      throw new Error(`a tunnel certificate needs a CA certificate PEM (tunnel ${await fx.get("tunnel")})`);
    },
  },
  async kick(fx, args) {
    const session = typeof args[1] === "object" && args[1] && "session_id" in args[1] ? String((args[1] as { session_id: string }).session_id) : String(args[0]);
    await sdk(fx.client).beta.sessions.events.send(session, { events: [{ type: "user.message", content: [{ type: "text", text: "Say done." }] }] });
  },
  file: (content, name) => anthropicToFile(Buffer.from(content), name),
  isTerminal: (ev) => ev.type === "session.status_idle" || ev.type === "session.status_terminated" || ev.type === "session.thread_status_idle",
};

const OPENAI_MODEL = "gpt-5.5";
const url = (v: string) => (/^https?:\/\//.test(v) ? undefined : "https://mcp.example.com/mcp");

const openai: Adapter = {
  makeClient: (w) => new OpenAI({ baseURL: `${w.origin}/openai/v1`, apiKey: w.tenantKey, maxRetries: 0, timeout: 30_000 }) as unknown as Client,
  values: {
    agent_id: "agent",
    session_id: "session",
    automation_id: "automation",
    invocation_id: "invocation",
    environment_template_id: "environment_template",
    environment_id: "environment",
    artifact_id: "artifact",
    subagent_id: "subagent",
    turn_id: "turn",
    vault_id: "vault",
    credential_id: "credential",
    store_id: "memory_store",
    note_id: "memory_note",
  },
  positional: {},
  keys: { vault_ids: "vault", file_id: "file" },
  formats: {
    model: (v) => (v === "model" || v === "string" || v === "x" ? OPENAI_MODEL : undefined),
    mcp_server_url: url,
    server_url: url,
    token_endpoint: (v) => (/^https?:\/\//.test(v) ? undefined : "https://auth.example.com/oauth/token"),
    timezone: (v) => (v === "x" || v === "timezone" || v === "string" ? "UTC" : undefined),
    expression: (v) => (v === "x" || v === "expression" || v === "string" ? "0 9 * * 1-5" : undefined),
    expires_at: (v) => (v === "expires_at" ? "2030-01-01T00:00:00Z" : undefined),
    resource: (v) => (v === "resource" ? "https://mcp.example.com/mcp" : undefined),
    path: (v) => (v === "path" ? "/workspace/data" : v === "x" ? "/workspace/data/conformance.txt" : undefined),
    expected_revision: (v) => (v === 0 ? 1 : undefined),
    page: (v) => (v === "page" ? DROP : undefined),
    after: (v) => (v === "after" ? DROP : undefined),
    before: (v) => (v === "before" ? DROP : undefined),
  },
  prime: {
    "beta.agents.list": "agent",
    "beta.agents.environments.list": "environment",
    "beta.agents.environments.files.list": "environment_file",
    "beta.agents.environments.templates.list": "environment_template",
    "beta.agents.sessions.list": "session",
    "beta.agents.sessions.artifacts.list": "artifact",
    "beta.agents.sessions.items.list": "turn",
    "beta.agents.sessions.subagents.list": "subagent",
    "beta.agents.sessions.traces.list": "turn",
    "beta.agents.sessions.turns.list": "turn",
    "beta.agents.sessions.turns.items.list": "turn",
    "beta.agents.vaults.list": "vault",
    "beta.agents.vaults.credentials.list": "credential",
    "beta.agents.memoryStores.list": "memory_store",
    "beta.agents.memoryStores.notes.list": "memory_note",
    "beta.agents.historyStores.list": "history_store",
    "beta.agents.historyStores.sessions.list": "history_store_session",
    "beta.agents.automations.list": "automation",
    "beta.agents.automations.invocations.list": "invocation",
  },
  kindFor: (method, argsJson, kind) => {
    if (kind === "credential" && argsJson.includes('"mcp_oauth"')) return "oauth_credential";
    if (method.startsWith("beta.agents.sessions.artifacts.")) {
      if (kind === "session") return "artifact_session";
      if (kind === "environment") return "artifact_environment";
    }
    if (method.startsWith("beta.agents.sessions.subagents.")) {
      if (kind === "session") return "subagent_session";
      if (kind === "turn") return "subagent_turn";
    }
    if (method.startsWith("beta.agents.historyStores.") && kind === "memory_store") {
      return "history_store";
    }
    return kind;
  },
  recipes: {
    agent: async (fx) => (await sdk(fx.client).beta.agents.create({ model: OPENAI_MODEL, name: "conformance" })).id,
    file: async (fx) => (await (fx.client as { files: { create: (p: unknown) => Promise<{ id: string }> } }).files.create({ file: await openaiToFile(Buffer.from("conformance\n"), "notes.txt"), purpose: "user_data" })).id,
    environment: async (fx) => (await sdk(fx.client).beta.agents.environments.create({ environment: { type: "openai_hosted" } })).id,
    environment_file: async (fx) =>
      (await sdk(fx.client).beta.agents.environments.files.create(await fx.get("environment"), { type: "inline", path: "/workspace/data/conformance.txt", data: Buffer.from("conformance\n").toString("base64") })).path,
    environment_template: async (fx) => (await sdk(fx.client).beta.agents.environments.templates.create({ name: "conformance" })).id,
    session: async (fx) => (await sdk(fx.client).beta.agents.sessions.create({ agent_id: await fx.get("agent"), environment: { type: "none" } })).id,
    memory_store: async (fx) => (await sdk(fx.client).beta.agents.memoryStores.create({ name: "conformance" })).id,
    memory_note: async (fx) =>
      (await sdk(fx.client).beta.agents.memoryStores.notes.create(await fx.get("memory_store"), { path: "notes/conformance.md", content: "conformance" })).id,
    history_store: async (fx) => (await sdk(fx.client).beta.agents.historyStores.create({ name: "conformance" })).id,
    history_store_session: async (fx) =>
      (
        await sdk(fx.client).beta.agents.sessions.create({
          agent: { model: OPENAI_MODEL, tools: [{ type: "history", store_id: await fx.get("history_store") }] },
          environment: { type: "none" },
        })
      ).id,
    vault: async (fx) => (await sdk(fx.client).beta.agents.vaults.create({ name: "conformance" })).id,
    credential: async (fx) =>
      (await sdk(fx.client).beta.agents.vaults.credentials.create(await fx.get("vault"), { name: "conformance", auth: { type: "static_bearer", token: "conformance-token", mcp_server_url: "https://mcp.example.com/mcp" } })).id,
    oauth_credential: async (fx) =>
      (
        await sdk(fx.client).beta.agents.vaults.credentials.create(await fx.get("vault"), {
          name: "conformance-oauth",
          auth: {
            type: "mcp_oauth",
            mcp_server_url: "https://mcp.example.com/mcp",
            access_token: "conformance-access",
            expires_at: "2030-01-01T00:00:00Z",
            refresh: {
              refresh_token: "conformance-refresh",
              client_id: "conformance",
              token_endpoint: "https://auth.example.com/oauth/token",
              token_endpoint_auth: { type: "client_secret_basic", client_secret: "conformance-secret" },
            },
          },
        })
      ).id,
    automation: async (fx) =>
      (
        await sdk(fx.client).beta.agents.automations.create({
          type: "periodic",
          name: "conformance",
          expression: "0 9 * * 1-5",
          timezone: "UTC",
          target: { type: "new_session", agent_id: await fx.get("agent"), environment: { type: "none" }, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] },
        })
      ).id,
    invocation: async (fx) => (await sdk(fx.client).beta.agents.automations.invocations.create(await fx.get("automation"))).id,
    turn: async (fx) => {
      const session = await fx.get("session");
      await sdk(fx.client).beta.agents.sessions.events.create(session, { events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] }] });
      await waitFor(async () => (await sdk(fx.client).beta.agents.sessions.retrieve(session)).status === "idle", "the session to go idle after a turn");
      const page = await sdk(fx.client).beta.agents.sessions.turns.list(session);
      const id = page.data?.[0]?.id;
      if (!id) throw new Error("the session lists no turn");
      return id;
    },
    subagent_session: async (fx) => {
      const agent = (await sdk(fx.client).beta.agents.create({ model: OPENAI_MODEL, name: "conformance-multi", multi_agent: { enabled: true, max_concurrent_subagents: 2 } })).id;
      const session = (
        await sdk(fx.client).beta.agents.sessions.create({
          agent_id: agent,
          environment: { type: "none" },
          input: '[CALL:delegate {"prompt":"Reply with done."}]',
        })
      ).id;
      await waitFor(async () => (await sdk(fx.client).beta.agents.sessions.retrieve(session)).status === "idle", "the session to go idle after delegating to a subagent");
      return session;
    },
    subagent: async (fx) => {
      const page = await sdk(fx.client).beta.agents.sessions.subagents.list(await fx.get("subagent_session"));
      const id = page.data?.[0]?.id;
      if (!id) throw new Error("the session lists no subagent after delegating");
      return id;
    },
    subagent_turn: async (fx) => {
      const page = await sdk(fx.client).beta.agents.sessions.subagents.turns.list(await fx.get("subagent"), { session_id: await fx.get("subagent_session") });
      const id = page.data?.[0]?.id;
      if (!id) throw new Error("the subagent lists no turn");
      return id;
    },
    artifact_session: async (fx) => {
      const session = (
        await sdk(fx.client).beta.agents.sessions.create({
          agent_id: await fx.get("agent"),
          environment: { type: "openai_hosted" },
          input: '[CALL:write {"path":"/workspace/outputs/conformance.txt","content":"conformance artifact\\n"}]',
        })
      ).id;
      await waitFor(async () => (await sdk(fx.client).beta.agents.sessions.retrieve(session)).status === "idle", "the session to go idle after writing an artifact");
      return session;
    },
    artifact_environment: async (fx) => {
      const session = await sdk(fx.client).beta.agents.sessions.retrieve(await fx.get("artifact_session"));
      const id = session.environment?.id;
      if (!id) throw new Error("the artifact session has no environment id");
      return id;
    },
    artifact: async (fx) => {
      const page = await sdk(fx.client).beta.agents.sessions.artifacts.list(await fx.get("artifact_session"));
      const id = page.data?.[0]?.id;
      if (!id) throw new Error("the session lists no artifact after writing /workspace/outputs/conformance.txt");
      return id;
    },
  },
  async kick(fx, args) {
    const session = String(args[0]);
    await sdk(fx.client).beta.agents.sessions.events.create(session, { events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "Say done." }] }] }] });
  },
  file: (content, name) => openaiToFile(Buffer.from(content), name),
  isTerminal: (ev) => typeof ev.type === "string" && /turn\.(completed|failed|cancelled|incomplete)$|session\.(idle|completed|failed)$/.test(ev.type),
};

export const ADAPTERS: Record<string, Adapter> = { anthropic, openai };
