import securityApp, { CamelfsContainerDO as SecurityContainerDO } from "./camelfs-security-worker.ts";
import type { Env } from "../../worker/src/types.ts";
export * from "./camelfs-security-worker.ts";

/**
 * The container DO with a stand-in object cache that holds EVERY hash asked of it, foreign or never stored ("cached:"
 * plus the hash). Workers Caching does not run locally, so this is how a test shows the cache is consulted only for
 * hashes the VM's lineage owns: a foreign hash must still be 404, identical to a missing one, and never reach it.
 */
export class CamelfsContainerDO extends SecurityContainerDO {
  private cacheCalls: Array<{ scope: string; hash: string }> = [];

  protected override async fetchCachedObject(scope: string, hash: string): Promise<Response> {
    this.cacheCalls.push({ scope, hash });
    const body = new TextEncoder().encode(`cached:${hash}`);
    return new Response(body, { headers: { "Content-Length": String(body.byteLength), "X-Camelfs-Object-Built-At": "1" } });
  }

  async takeCacheCalls(): Promise<Array<{ scope: string; hash: string }>> {
    const calls = this.cacheCalls;
    this.cacheCalls = [];
    return calls;
  }
}

const vmIdOf = (lineage: string) => `vm_${btoa(lineage).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_")}_0000000000000000`;

export default {
  ...securityApp,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const calls = /^\/_cache-calls\/([^/]+)$/.exec(url.pathname);
    if (calls) {
      const ns = env.CAMELFS_CONTAINER_DO as unknown as DurableObjectNamespace<CamelfsContainerDO>;
      return Response.json(await ns.get(ns.idFromName(vmIdOf(calls[1]!))).takeCacheCalls());
    }
    // The real CamelfsObjectCache through its loopback binding, as the container DO calls it.
    const direct = /^\/_object-cache$/.exec(url.pathname);
    if (direct) {
      const { scope, url: target, method } = await request.json() as { scope: string; url: string; method?: string };
      const exports = (ctx as unknown as { exports: { CamelfsObjectCache: (o: { props: { scope: string } }) => Fetcher } }).exports;
      return exports.CamelfsObjectCache({ props: { scope } }).fetch(target, { method: method ?? "GET" });
    }
    return securityApp.fetch(request, env, ctx);
  },
};
