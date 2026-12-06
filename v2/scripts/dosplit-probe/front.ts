// Probe front: times one RPC to a probe DO in another script (BIG, CAMELFS, AGENT, TRIVIAL) or this one (LOCAL).
//   GET /ping?t=big&id=<name>       one call; a new name is a fresh DO
//   GET /hop?t=local&id=<name>&n=30 n sequential calls to one (warm) DO, each timed
export { ProbeDO } from "./probe-do.ts";

type NS = DurableObjectNamespace<import("./probe-do.ts").ProbeDO>;
type Env = Record<"BIG" | "CAMELFS" | "AGENT" | "TRIVIAL" | "LOCAL", NS>;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const u = new URL(req.url);
    const ns = env[(u.searchParams.get("t") ?? "").toUpperCase() as keyof Env];
    if (!ns) return new Response("t=big|camelfs|agent|trivial|local", { status: 400 });
    const stub = ns.get(ns.idFromName(u.searchParams.get("id") ?? crypto.randomUUID()));
    const n = u.pathname === "/hop" ? Math.min(100, Number(u.searchParams.get("n") ?? 30)) : 1;
    const samples: { ms: number; isolateFirst: boolean; instanceFirst: boolean }[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const r = await stub.ping();
      samples.push({ ms: performance.now() - t0, ...r });
    }
    return Response.json({ colo: (req as { cf?: { colo?: string } }).cf?.colo, samples });
  },
};
