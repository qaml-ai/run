import { WorkerEntrypoint } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { resolveEgressCredentials } from "../compat/vaults.ts";
import { egressSubstitutionFailed, substituteEgressSecretsEffect, type EgressSecretsProps } from "../lib/egress-secrets.ts";
import { hostMatches } from "../lib/network-policy.ts";
import { getTenantStub } from "../tenant-do.ts";
import type { Env } from "../types.ts";
import type { CamelfsContainerDO } from "./container-do.ts";

export const BLOB_HOST = "camelfs.internal";
export const BLOB_HEADERS = { "Cache-Control": "private, no-store" } as const;

/** Hop-by-hop headers (RFC 9110 7.6.1): they describe the gateway's connection to the origin, not the container's. */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer", "upgrade"]);

/**
 * The origin's response for the container, without its hop-by-hop headers. The upstream response carries hop-by-hop
 * headers of the gateway's own connection, and the platform's interception honoured them: every proxied response
 * closed the container's connection (`Connection: close`), so clients reconnected for each request and apt re-sent its
 * pipelined requests. On the pilot (2026-12-03) that path delivered about 1 apt run in 10 with one file's region out of
 * order although the Worker had received the right bytes (3 in 30 runs); without those headers the connection stays
 * alive and 60 runs had none. The body streams through unchanged.
 */
function withoutHopByHop(res: Response): Response {
  // A WebSocket upgrade is handed back as it is (a Response cannot be built with status 101).
  if ((res as Response & { webSocket?: unknown }).webSocket) return res;
  const headers = new Headers();
  for (const [k, v] of res.headers) if (!HOP_BY_HOP.has(k)) headers.append(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export function missingBlobResponse(): Response {
  return new Response(null, { status: 404, headers: BLOB_HEADERS });
}

/** Only the platform's outbound binding supplies props; HTTP callers cannot select a DO. */
export class CamelfsBlobGateway extends WorkerEntrypoint<Env, { containerId: string }> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
    if (request.method !== "GET" || url.origin !== `http://${BLOB_HOST}` || url.search || !match) return missingBlobResponse();
    const ns = this.env.CAMELFS_CONTAINER_DO;
    const id = ns && this.ctx.props.containerId;
    if (!ns || !id) return missingBlobResponse();
    // This gateway awaits a Response directly, so use the DO method signature without the RPC pipelining types.
    const stub = ns.get(ns.idFromString(id)) as unknown as Pick<CamelfsContainerDO, "readBlob">;
    return stub.readBlob(match[1]!);
  }
}

/** The page a blocked request gets: 403 naming the host, as Claude Managed Agents answers. */
function egressBlocked(host: string, why: string): Response {
  return new Response(`camelRun blocked this request: ${why} (${host.slice(0, 253)})\n`, {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Camelrun-Egress": "blocked" },
  });
}

/**
 * Props of CamelfsEgressGateway: the allowlist, or (`blockedHosts` nonempty) a denylist with `allowedHosts` empty, or
 * `allowedHosts: null` for an unrestricted VM routed here for its vault variables; `secrets` are those variables.
 */
export type EgressProps = { allowedHosts: string[] | null; blockedHosts?: string[]; secrets?: EgressSecretsProps };

/**
 * Every HTTP and HTTPS request a limited-network container makes lands here (`interceptAllOutboundHttp` and
 * `interceptOutboundHttps("*")` with the container's internet off). It forwards a request only when the URL's host
 * is allowed; the URL comes from the Host header, which the container controls, so that is what is checked (not the
 * TLS server name). Redirects go back to the container, whose next request is checked again. The allowed hosts come
 * from props, which only the platform's outbound binding supplies.
 */
export class CamelfsEgressGateway extends WorkerEntrypoint<Env, EgressProps> {
  fetch(request: Request): Promise<Response> {
    return Effect.runPromise(fetchEgress(request, this.env, this.ctx.props));
  }
}

const fetchEgress = Effect.fn("CamelfsEgressGateway.fetch")(function*(request: Request, env: Env, props: EgressProps) {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return egressBlocked("?", "the request has no valid URL");
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "http:" && url.protocol !== "https:") return egressBlocked(host, "only HTTP and HTTPS can leave the sandbox");
  // null: an unrestricted VM routed here only for its vault variables (`egressWithSecrets`); any host is reachable.
  const allowedHosts = props.allowedHosts === undefined ? [] : props.allowedHosts;
  if (allowedHosts !== null) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return egressBlocked(host, "IP addresses are not allowed hosts");
    if (url.username || url.password) return egressBlocked(host, "URLs with credentials are not allowed");
    const blocked = props.blockedHosts;
    if (blocked && blocked.length > 0) {
      // Check exact host matches before substituting credentials. A blocked host does not cover subdomains.
      if (blocked.includes(host.replace(/\.$/, ""))) return egressBlocked(host, "host is in this environment's blocked hosts");
    } else if (!hostMatches(host, allowedHosts)) {
      return egressBlocked(host, "host is not in this environment's allowed hosts");
    }
  }
  const secrets = props.secrets;
  if (!secrets?.bindings.length) return yield* Effect.promise(async () => withoutHopByHop(await fetch(new Request(request, { redirect: "manual" }))));
  return yield* egressWithSecrets(request, env, secrets);
});

/**
 * A request of a VM with vault environment variables (`lib/egress-secrets.ts`): each placeholder is replaced by its
 * credential's secret, read from the tenant's vault now, only where the credential allows (host, headers or body).
 * When a placeholder must be replaced and cannot be, the request is not sent: the sandbox gets a 502.
 */
const egressWithSecrets = Effect.fn("CamelfsEgressGateway.substitute")(function*(request: Request, env: Env, secrets: EgressSecretsProps) {
  const tenant = getTenantStub(env, secrets.tenantId);
  const out = yield* substituteEgressSecretsEffect(request, secrets.bindings, (bindings) =>
    resolveEgressCredentials(env, tenant, secrets.tenantId, bindings));
  if (out instanceof Response) return out;
  return yield* Effect.promise(async () => {
    try {
      return withoutHopByHop(await fetch(out, { redirect: "manual" }));
    } catch (err) {
      // A streamed body stops at a placeholder whose credential is gone (EgressSubstitutionError): not sent whole.
      if (err instanceof Error && err.name === "EgressSubstitutionError") return egressSubstitutionFailed(err.message);
      throw err;
    }
  });
});
