import app, { AgentDO as RuntimeAgentDO, ChannelDO as RuntimeChannelDO } from "../../worker/src/index.ts";
import type { ChannelRunEvent } from "../../worker/src/channels/types.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import { ApiError, type Env } from "../../worker/src/types.ts";

export { SignupGuardDO, TenantDO, VoiceCallDO } from "../../worker/src/index.ts";

/**
 * The private connect card (URL-mode inputs) without a model or an MCP server: the ChannelDO gets a seeded turn and
 * the run's `input_required` event directly, and the AgentDO records what the channel answers instead of resuming.
 */
export class AgentDO extends RuntimeAgentDO {
  private async record(kind: string, value: unknown) {
    const list = ((await this.ctx.storage.get<unknown[]>(`fixture:${kind}`)) ?? []);
    list.push(value);
    await this.ctx.storage.put(`fixture:${kind}`, list);
  }

  override async respondToInput(inputId: string, body?: Record<string, unknown>, trustedResponder = false, onBehalfOf?: string): Promise<any> {
    // An input whose id says so has expired on the agent's side (answered elsewhere, or timed out).
    if (inputId.includes("expired")) throw new ApiError(410, "input_expired", "Input expired");
    // The run ended while the answer was on its way.
    if (inputId.includes("gone")) throw new ApiError(409, "run_changed", "The run owning this input is no longer active");
    // At the concurrency limit the first time: the input stays pending, and the same answer goes through the next time.
    if (inputId.includes("busy") && !(await this.ctx.storage.get(`fixture:tried:${inputId}`))) {
      await this.ctx.storage.put(`fixture:tried:${inputId}`, true);
      throw new ApiError(429, "too_many_active_agents", "Too many agents are busy");
    }
    await this.record("responses", { inputId, body, trustedResponder, onBehalfOf });
    return { id: "run_fixture", status: "running" };
  }

  override async startRun(body: { prompt?: unknown; supersedeInputs?: boolean }): Promise<any> {
    await this.record("runs", { prompt: body.prompt, supersedeInputs: body.supersedeInputs });
    return { id: `run_started_${Date.now()}`, status: "running" };
  }

  override async watchRunForChannel(): Promise<any> {
    return { status: "running" };
  }

  async fixtureCalls() {
    return {
      responses: (await this.ctx.storage.get<unknown[]>("fixture:responses")) ?? [],
      runs: (await this.ctx.storage.get<unknown[]>("fixture:runs")) ?? [],
    };
  }
}

export class ChannelDO extends RuntimeChannelDO {
  seedTurn(seed: { runId: string; agentId: string; conversation: string; thread: string | null; chatType: string; asker: string; meta?: Record<string, string> }) {
    const sql = this.ctx.storage.sql;
    const key = `${seed.conversation}|${seed.thread ?? ""}`;
    const now = Date.now();
    sql.exec(
      `INSERT INTO threads (target_key, conversation, thread, meta_json, agent_key, agent_id, updated_at) VALUES (?1, ?2, ?3, ?4, 'fixture', ?5, ?6)
       ON CONFLICT(target_key) DO UPDATE SET meta_json = excluded.meta_json, agent_id = excluded.agent_id`,
      key, seed.conversation, seed.thread, JSON.stringify({ chatType: seed.chatType, senderId: seed.asker, workspace: "T1", ...seed.meta }), seed.agentId, now,
    );
    sql.exec(
      `INSERT INTO turns (run_id, agent_id, target_key, asker, asker_verified, status, started_at) VALUES (?1, ?2, ?3, ?4, 1, 'running', ?5)`,
      seed.runId, seed.agentId, key, seed.asker, now,
    );
    sql.exec("INSERT INTO names (key, name, at) VALUES (?1, 'Ada', ?2) ON CONFLICT(key) DO NOTHING", `u:${seed.asker}`, now);
  }

  /** A private part that was going out when the isolate went away, then the drain that finds it. */
  async interruptedPrivate(seed: { targetKey: string; inputId: string; url: string }) {
    this.ctx.storage.sql.exec(
      "INSERT INTO outbox (target_key, run_id, body_json, state, next_at, created_at) VALUES (?1, NULL, ?2, 'sending', ?3, ?3)",
      seed.targetKey, JSON.stringify({ op: "send_private", userId: "U1", forInput: seed.inputId, part: { type: "text", markdown: seed.url } }), Date.now(),
    );
    await (this as unknown as { drainOutbox(): Promise<void> }).drainOutbox();
  }

  runEvent(message: ChannelRunEvent) {
    return this.onRunEvent(message);
  }

  storedState() {
    const sql = this.ctx.storage.sql;
    return {
      inputs: sql.exec("SELECT input_id, kind, state, asker, message_ref FROM pending_inputs").toArray(),
      outbox: sql.exec("SELECT body_json, state, error FROM outbox ORDER BY id").toArray(),
      events: sql.exec("SELECT type, outcome, detail FROM events ORDER BY id").toArray(),
      inbox: sql.exec("SELECT state FROM inbox").toArray(),
      threads: sql.exec("SELECT target_key, agent_id FROM threads").toArray(),
    };
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/__test\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const body = await request.json<{ id: string; agentId: string; seed: Parameters<ChannelDO["seedTurn"]>[0]; event: ChannelRunEvent }>();
    const channel = () => env.CHANNEL_DO!.getByName(body.id) as unknown as DurableObjectStub<ChannelDO>;
    try {
      switch (match[1]) {
        case "seed": await channel().seedTurn(body.seed); return Response.json(null);
        case "event": await channel().runEvent(body.event); return Response.json(null);
        case "interrupted": await channel().interruptedPrivate((body as unknown as { seed: { targetKey: string; inputId: string; url: string } }).seed); return Response.json(null);
        case "state": return Response.json(await channel().storedState());
        case "agent": {
          const agent = env.AGENT_DO.get(env.AGENT_DO.idFromName(body.agentId)) as unknown as DurableObjectStub<AgentDO>;
          return Response.json(await agent.fixtureCalls());
        }
        default: return new Response(null, { status: 404 });
      }
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
