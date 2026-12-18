// An in-memory camelRun /v2 API for the lifecycle tests: just the routes the providers call, with the behaviour that
// matters to them (If-None-Match on create, tokens and webhook secrets only at creation, asynchronous agent deletion,
// schedules upserted by id, 404s with the API's error shape).

import { CamelRun } from "../../../v2/sdk/src/index.ts";

type Json = Record<string, any>;

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Json | undefined;
}

export class FakeCamelRun {
  readonly calls: Call[] = [];
  readonly agents = new Map<string, Json>(); // by id
  readonly definitions = new Map<string, Json>();
  readonly skills = new Map<string, Json>();
  readonly tokens = new Map<string, Json>();
  readonly webhooks = new Map<string, Json>();
  readonly repos = new Map<string, Json>();
  readonly schedules = new Map<string, Map<string, Json>>(); // agent id -> schedule id -> schedule
  /** Agent ids being deleted, with how many more status reads answer `deleting`. */
  readonly deleting = new Map<string, number>();
  /** How many status reads a new deletion stays `deleting` for. */
  deletionPolls = 2;
  failDeletion = false;
  private seq = 0;

  client(): CamelRun {
    return new CamelRun({ apiKey: "cr_test_key", baseUrl: "https://camelrun.test", fetch: (url, init) => this.fetch(url, init) });
  }

  writes(): Call[] {
    return this.calls.filter((c) => c.method !== "GET");
  }

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(6, "0")}`;
  }

  private agentByIdOrKey(idOrKey: string): Json | undefined {
    return this.agents.get(idOrKey) ?? [...this.agents.values()].find((a) => a.key === idOrKey);
  }

  private async fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Json) : undefined;
    const headers = init?.headers ?? {};
    const path = u.pathname;
    this.calls.push({ method, path: path + u.search, headers, body });
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent); // ["v2", ...]
    const [, kind, a, b, c] = parts;
    const createOnly = headers["If-None-Match"] === "*";

    if (kind === "agents" && a !== undefined && b === undefined && method === "PUT") {
      const existing = this.agentByIdOrKey(a);
      if (existing && createOnly) return err(412, "agent_exists", `Agent '${a}' already exists`);
      const agent = existing ?? { id: this.id("agt"), key: a, repoId: null, branch: "refs/heads/main" };
      Object.assign(agent, body);
      if (!existing) this.agents.set(agent.id, agent);
      const model = agent.model ?? "camelrun/default";
      return ok({ ...agent, effectiveModel: model === "camelrun/default" ? "azure/gpt-6-luna" : model, agentToken: `agt_tok_${agent.id}` });
    }
    if (kind === "agents" && a !== undefined && b === undefined && method === "GET") {
      const agent = this.agentByIdOrKey(a);
      return agent ? ok(agent) : err(404, "agent_not_found", `No agent '${a}'`);
    }
    if (kind === "agents" && a !== undefined && b === undefined && method === "DELETE") {
      const agent = this.agentByIdOrKey(a);
      if (!agent) return err(404, "agent_not_found", `No agent '${a}'`);
      this.deleting.set(agent.id, this.deletionPolls);
      return ok(deletion(agent, "deleting"), 202);
    }
    if (kind === "agents" && a !== undefined && b === "deletion" && method === "GET") {
      const agent = this.agents.get(a);
      const left = this.deleting.get(a);
      if (!agent || left === undefined) return err(404, "deletion_not_found", `No deletion of '${a}'`);
      if (this.failDeletion) return ok({ ...deletion(agent, "failed"), error: { message: "storage wipe failed" } });
      if (left > 0) {
        this.deleting.set(a, left - 1);
        return ok(deletion(agent, "deleting"));
      }
      this.agents.delete(a);
      this.schedules.delete(a);
      return ok(deletion(agent, "deleted"));
    }
    if (kind === "agents" && a !== undefined && b === "schedules") {
      const agent = this.agentByIdOrKey(a);
      if (!agent) return err(404, "agent_not_found", `No agent '${a}'`);
      const list = this.schedules.get(agent.id) ?? new Map<string, Json>();
      this.schedules.set(agent.id, list);
      if (method === "POST") {
        const id = body?.id ?? this.id("sch");
        const s = { ...(list.get(id) ?? {}), ...body, id, nextDueAt: 1_800_000_000_000 };
        list.set(id, s);
        return ok(s);
      }
      if (method === "GET") return ok({ schedules: [...list.values()] });
      if (method === "DELETE" && c !== undefined) {
        return list.delete(c) ? ok({ deleted: true }) : err(404, "schedule_not_found", `No schedule '${c}'`);
      }
    }

    if (kind === "definitions") {
      if (method === "GET" && a === undefined) return ok({ definitions: [...this.definitions.values()] });
      if (method === "PUT" && a !== undefined) {
        const existing = this.definitions.get(a);
        if (existing && createOnly) return err(412, "definition_exists", `Definition '${a}' already exists`);
        const d = { ...body, slug: a, createdAt: existing?.createdAt ?? 1, updatedAt: (existing?.updatedAt ?? 0) + 1 };
        this.definitions.set(a, d);
        return ok(d);
      }
      if (method === "DELETE" && a !== undefined) {
        return this.definitions.delete(a) ? ok({ deleted: true }) : err(404, "definition_not_found", `No definition '${a}'`);
      }
    }

    if (kind === "skills") {
      const slug = parts.slice(2).join("/");
      if (method === "PUT") {
        const existing = this.skills.get(slug);
        const changed = !existing || existing.markdown !== body?.markdown || JSON.stringify(existing.files) !== JSON.stringify(body?.files ?? {});
        const s = {
          slug, name: body?.name ?? slug.split("/").pop(), description: body?.description ?? "", tags: body?.tags ?? [],
          markdown: body?.markdown, files: body?.files ?? {}, version: (existing?.version ?? 0) + (changed ? 1 : 0),
          contentHash: `sha256-${slug}-${(existing?.version ?? 0) + (changed ? 1 : 0)}`, createdAt: existing?.createdAt ?? 1, updatedAt: 2,
        };
        this.skills.set(slug, s);
        return ok(s);
      }
      if (method === "GET") {
        const s = this.skills.get(slug);
        return s ? ok(s) : err(404, "skill_not_found", `No skill '${slug}'`);
      }
      if (method === "DELETE") {
        return this.skills.delete(slug) ? ok({ ok: true, deleted: true }) : err(404, "skill_not_found", `No skill '${slug}'`);
      }
    }

    if (kind === "tokens") {
      if (method === "POST") {
        const id = this.id("key");
        const t = { id, name: body?.name, scopes: body?.scopes ?? ["*"], prefix: `cr_live_${id.slice(-4)}`, createdAt: 5 };
        this.tokens.set(id, t);
        return ok({ ...t, token: `cr_live_secret_${id}` }, 201);
      }
      if (method === "GET") return ok({ tokens: [...this.tokens.values()] });
      if (method === "DELETE" && a !== undefined) {
        return this.tokens.delete(a) ? ok({ deleted: true }) : err(404, "token_not_found", `No API key '${a}'`);
      }
    }

    if (kind === "webhooks") {
      if (method === "POST") {
        const id = this.id("wh");
        const w = { id, url: body?.url, events: body?.events ?? ["*"], enabled: true };
        this.webhooks.set(id, { ...w, secret: body?.secret ?? `whsec_${id}` });
        return ok({ ...w, secret: body?.secret ?? `whsec_${id}` }, 201);
      }
      if (method === "GET") return ok({ webhooks: [...this.webhooks.values()].map(({ secret: _s, ...w }) => w) });
      if (method === "PATCH" && a !== undefined) {
        const w = this.webhooks.get(a);
        if (!w) return err(404, "webhook_not_found", `No webhook '${a}'`);
        Object.assign(w, body);
        const { secret: _s, ...out } = w;
        return ok(out);
      }
      if (method === "DELETE" && a !== undefined) {
        return this.webhooks.delete(a) ? ok({ deleted: true }) : err(404, "webhook_not_found", `No webhook '${a}'`);
      }
    }

    if (kind === "repos") {
      if (method === "POST") {
        const repoId = this.id("repo");
        const r = { repoId, name: body?.name, lineage: `lin_${repoId}`, defaultRef: "refs/heads/main", commit: "c0", createdAt: 7 };
        this.repos.set(repoId, r);
        return ok(r, 201);
      }
      if (method === "GET" && a !== undefined) {
        const r = this.repos.get(a);
        return r ? ok(r) : err(404, "repo_not_found", `No repo '${a}'`);
      }
      if (method === "DELETE" && a !== undefined) {
        return this.repos.delete(a) ? ok({ deleted: true }) : err(404, "repo_not_found", `No repo '${a}'`);
      }
    }

    return err(500, "fake_unhandled", `fake camelRun has no route for ${method} ${path}`);
  }
}

function deletion(agent: Json, status: "deleting" | "deleted" | "failed"): Json {
  return {
    object: "agent_deletion", agentId: agent.id, agentKey: agent.key, status, deletionId: `del_${agent.id}`,
    statusUrl: `/v2/agents/${agent.id}/deletion`, requestedAt: 1, deletedAt: status === "deleted" ? 2 : null,
    workflowState: null, error: null,
  };
}

function respond(status: number, payload: unknown) {
  const text = JSON.stringify(payload);
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    text: async () => text,
    json: async () => JSON.parse(text),
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
  });
}

const ok = (payload: unknown, status = 200) => respond(status, payload);
const err = (status: number, code: string, message: string) => respond(status, { error: { code, message } });
