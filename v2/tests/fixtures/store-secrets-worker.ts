// The tool header sealing fixture (its raw-row hooks), plus `POST /_store/create {binding, value}`: creates the local
// Secrets Store secret a binding names, through Miniflare's local admin API on the binding. Test only.
import base from "./tool-header-sealing-worker.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "./tool-header-sealing-worker.ts";

type AdminApi = { create(value: string): Promise<string> };
type Binding = Record<string, () => Promise<AdminApi>>;

export default {
  ...base,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (new URL(request.url).pathname !== "/_store/create") return base.fetch(request, env, ctx);
    const { binding, value } = await request.json() as { binding: string; value: string };
    const target = (env as unknown as Record<string, Binding | undefined>)[binding];
    if (!target) return Response.json({ error: `no binding ${binding}` }, { status: 400 });
    const admin = await target["SecretsStoreSecret::admin_api"]!();
    await admin.create(value);
    return Response.json({ ok: true });
  },
};
