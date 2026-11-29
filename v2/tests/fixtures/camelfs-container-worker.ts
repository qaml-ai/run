import app, {
  AgentDO, TenantDO, VoiceCallDO, CamelfsLineageDO, CamelfsContainerDO, CamelfsBlobGateway,
} from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export { AgentDO, TenantDO, VoiceCallDO, CamelfsLineageDO, CamelfsContainerDO, CamelfsBlobGateway };

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_test\/container-blobs\/([^/]+)\/([a-f0-9]{64})$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const namespace = env.CAMELFS_CONTAINER_DO!;
    const stub = namespace.get(namespace.idFromName(decodeURIComponent(match[1]!)));
    return (stub as unknown as CamelfsContainerDO).readBlob(match[2]!);
  },
};
