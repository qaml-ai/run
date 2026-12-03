import { CamelfsEgressGateway } from "../../worker/src/camelfs/container-do.ts";

export { CamelfsEgressGateway };

/**
 * Calls CamelfsEgressGateway as a limited container's intercept does: through `ctx.exports` with the allowed hosts as
 * props. `/gw/<rest>` becomes `http://origin.test/<rest>` (allowed); `/blocked` asks for a host that is not.
 */
export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const exports = (ctx as unknown as { exports: { CamelfsEgressGateway: (o: { props: { allowedHosts: string[] } }) => Fetcher } }).exports;
    const gateway = exports.CamelfsEgressGateway({ props: { allowedHosts: ["origin.test"] } });
    // `/headers/<rest>`: the gateway's response headers for `/<rest>`, as the container's intercept receives them.
    if (url.pathname.startsWith("/headers/")) {
      const res = await gateway.fetch(new Request(`http://origin.test/${url.pathname.slice("/headers/".length)}`, request));
      return Response.json({ status: res.status, headers: [...res.headers], body: await res.text() });
    }
    const target = url.pathname === "/blocked" ? "http://other.test/" : `http://origin.test${url.pathname.replace(/^\/gw/, "")}`;
    return gateway.fetch(new Request(target, request));
  },
};
