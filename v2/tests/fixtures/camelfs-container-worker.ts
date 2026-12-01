import app, { type CamelfsLineageDO, type CamelfsContainerDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";
import { ApiError } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

/** Test-only hooks into the container and lineage DOs; the production Worker has none of these routes. */
export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const blob = /^\/_test\/container-blobs\/([^/]+)\/([a-f0-9]{64})$/.exec(url.pathname);
    if (blob) {
      const namespace = env.CAMELFS_CONTAINER_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(blob[1]!)));
      return (stub as unknown as CamelfsContainerDO).readBlob(blob[2]!);
    }
    // Binds a container (by its key) to a VM id, as a boot's /mount does: proves a container serves one VM only.
    const init = /^\/_test\/container-init\/([^/]+)$/.exec(url.pathname);
    if (init && request.method === "POST") {
      const namespace = env.CAMELFS_CONTAINER_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(init[1]!)));
      const { vmId } = (await request.json()) as { vmId: string };
      try {
        await (stub as unknown as CamelfsContainerDO).initializeLineage(vmId);
        return Response.json({ ok: true });
      } catch (err) {
        const e = err instanceof ApiError ? err : null;
        return Response.json({ error: { code: e?.code ?? "error", message: String(err) } }, { status: e?.status ?? 500 });
      }
    }
    // Stops a VM now (what the idle reaper does at the end of keep-warm).
    const stop = /^\/_test\/stop-vm\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (stop && request.method === "POST") {
      const namespace = env.CAMELFS_LINEAGE_DO!;
      const stub = namespace.get(namespace.idFromName(decodeURIComponent(stop[1]!)));
      return Response.json(await (stub as unknown as CamelfsLineageDO).stopVm(decodeURIComponent(stop[2]!)));
    }
    return app.fetch(request, env, ctx);
  },
};

