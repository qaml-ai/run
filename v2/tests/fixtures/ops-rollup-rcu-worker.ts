import app from "../../worker/src/index.ts";
import { verifyAdminHeader } from "../../worker/src/auth.ts";
import {
  captureBatch,
  captureCustomerHealth,
  copyRegistry,
  finishSlot,
  type OpsRollupTotals,
} from "../../worker/src/ops-rollup.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

/** The v2 worker plus step-level rollup controls and D1 inspection routes for tests/ops-rollup.test.ts. */
export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_test/")) {
      if (!verifyAdminHeader(env, request)) return Response.json({ error: "unauthorized" }, { status: 401 });
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (url.pathname === "/_test/rollup/copy-registry") {
        const registered = await copyRegistry(env, String(body.slot), Number(body.asOf));
        return Response.json({ registered });
      }
      if (url.pathname === "/_test/rollup/capture-batch") {
        const totals = await captureBatch(env, String(body.slot), Number(body.asOf), Number(body.batch ?? 0));
        return Response.json(totals);
      }
      if (url.pathname === "/_test/rollup/capture-customer-health") {
        await captureCustomerHealth(env, String(body.slot), Number(body.asOf), Number(body.days), Number(body.limit));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/_test/rollup/finish-slot") {
        await finishSlot(env, String(body.slot), body.totals as OpsRollupTotals);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/_test/ops-db/query") {
        const sql = String(body.sql);
        const params = Array.isArray(body.params) ? body.params : [];
        const { results } = await env.OPS_DB!.prepare(sql).bind(...params).all();
        return Response.json({ results });
      }
      if (url.pathname === "/_test/ops-db/run") {
        const sql = String(body.sql);
        const params = Array.isArray(body.params) ? body.params : [];
        await env.OPS_DB!.prepare(sql).bind(...params).run();
        return Response.json({ ok: true });
      }
    }
    return app.fetch(request, env, ctx);
  },
};
