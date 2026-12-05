// The Worker, plus `GET /__test/run-state/:agentId?since=` answering AgentDO.getRunState as the facades' streams call
// it, and `POST /__test/run-state/:agentId/settle` rewriting a run's usage as the settlement outbox does
// (tests/run-state-since.test.ts).
import app, { AgentDO as RuntimeAgentDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

export class AgentDO extends RuntimeAgentDO {
  settleUsageForTest(runId: string, costUsd: number) {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ usage_json: string }>("SELECT usage_json FROM runs WHERE id = ?1", runId).toArray()[0];
    if (!row) return false;
    sql.exec("UPDATE runs SET usage_json = ?1 WHERE id = ?2", JSON.stringify({ ...JSON.parse(row.usage_json), costUsd }), runId);
    return true;
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const m = /^\/__test\/run-state\/([^/]+)(\/settle)?$/.exec(url.pathname);
    if (!m) return app.fetch(request, env, ctx);
    const stub = env.AGENT_DO.get(env.AGENT_DO.idFromName(decodeURIComponent(m[1]!))) as unknown as AgentDO;
    if (m[2]) {
      const { runId, costUsd } = (await request.json()) as { runId: string; costUsd: number };
      return Response.json({ ok: await stub.settleUsageForTest(runId, costUsd) });
    }
    const since = url.searchParams.get("since");
    return Response.json(await stub.getRunState(since === null ? undefined : { since: Number(since) }));
  },
};
