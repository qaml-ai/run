import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ApiError, type Env } from "../types.ts";
import { DeadlineError, FetchError, fetchChecked, readBodyCapped, sleep, withTimeout } from "../lib/reliable.ts";
import { ENV_TRANSIENT_MAX_ATTEMPTS, ENV_TRANSIENT_RETRY_BASE_MS, envBuildRetryDelayMs, isTransientEnvBuildError } from "./env-retry.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { claimIsolateFirst } from "../lib/isolate-first.ts";
import { bindingPendingError, containerBindingPending, lineageBindingPending, refuseBindingPending } from "../lib/transfer-window.ts";
import { EXEC_OUTPUT_LIMITS, readResponseTextBounded, ResponseTooLargeError } from "../lib/exec-output.ts";
import {
  CHUNK_INDEX_MIN_BYTES, chunkIndexingStream, chunkIndexKey, decodeVmLineage, getObject, objectKey, putChunkIndex, storeVerifiedBlob,
  PART_UPLOAD_IN_FLIGHT, VERIFIED_BLOB_PART_BYTES, VerifiedPartUpload,
} from "./objects.ts";
import { hostMatches, sandboxEgress, sandboxEgressKey, type NetworkPolicy, type SandboxEgress } from "../lib/network-policy.ts";
import { assertSandboxPolicyConfirmed } from "../lib/sandbox-policy.ts";
import {
  egressSubstitutionFailed,
  normalizeEgressSecrets,
  substituteEgressRequest,
  egressKeyWithSecrets,
  vmEgressKey,
  type EgressSecretsProps,
} from "../lib/egress-secrets.ts";
import { recordCredentialUsage, resolveEgressCredentials } from "../credentials/resolver.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { DEBIAN_MIRROR_HOSTS, DEBIAN_SNAPSHOT_HOST, installsPackages, systemPackages, type SandboxEnvBuildPhase, type SandboxEnvironment, type SandboxEnvStatus } from "../lib/sandbox-env.ts";
import { deploymentVmSize, isVmSize, invalidInstanceType, vmSizeKey, vmSizesSupported, vmStartInstance, type VmSize } from "../lib/vm-size.ts";

declare global {
  namespace Cloudflare {
    interface GlobalProps { mainModule: typeof import("../index.ts"); }
  }
}

const BLOB_HOST = "camelfs.internal";
/** The VM's sandbox allowed hosts (sorted), or null for unrestricted; fixed by `initializeLineage`. */
const NETWORK_KEY = "egress-allowed-hosts-v1";
/**
 * A denylist VM's blocked hosts (sorted; absent for an allowlist or unrestricted). NETWORK_KEY is then [], so code from
 * before denylists, which reads only NETWORK_KEY, starts the container with no host allowed: closed, never open.
 */
const BLOCKED_KEY = "egress-blocked-hosts-v1";
/** The egress the running container was started with ("" unrestricted, `limited:<hosts>`, `blocked:<hosts>`, `|secrets:…` with vault variables). */
const STARTED_EGRESS_KEY = "egress-started-v1";
/** The VM's vault environment variables ({ tenantId, bindings }, no secret), fixed by `initializeLineage`; absent: none. */
const EGRESS_SECRETS_KEY = "egress-secrets-v1";
/** The environment a VM's container boots from ({ envKey, snapshotId }), fixed by `initializeLineage`; absent: bare image. */
const ENV_BIND_KEY = "env-bound-v1";
/** The instance type a VM's container starts at (lib/vm-size.ts), fixed by `initializeLineage`; absent: CAMELFS_CONTAINER_INSTANCE. */
const SIZE_BIND_KEY = "size-bound-v1";
/** An environment holder's row (`environmentEnsure`): one per (account, environment). */
const ENV_HOLDER_KEY = "env-holder-v1";
/** A holder's build container that continues from its system packages' snapshot ({ id }); absent: the bare image. */
const ENV_BUILD_BASE_KEY = "env-build-base-v1";
/**
 * The exact system package versions the environment's first successful build installed, and when it ran. Kept across
 * rebuilds (another image, an expired snapshot), which install exactly these versions: reproducible builds from the
 * Debian CDN, whose archive moves on.
 */
const ENV_SYSTEM_PINS_KEY = "env-system-pins-v1";
interface SystemPins { packages: string[]; pins: string[]; at: string }

/** YYYYMMDDTHHMMSSZ: a snapshot.debian.org timestamp. */
function debianTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** The install's own deadline inside the daemon, and the build's (an alarm handler runs at most 15 minutes). */
const ENV_INSTALL_TIMEOUT_S = 12 * 60;
const ENV_BUILD_DEADLINE_MS = 13 * 60_000;
/** One alarm's time for both stages of a build with system packages, and the least the tenant stage gets in it. */
const ENV_ALARM_BUDGET_MS = 14 * 60_000;
const ENV_TENANT_STAGE_MIN_MS = 6 * 60_000;
/** A pending build that has not finished in this long is started again (its alarm was lost). */
const ENV_BUILD_STALE_MS = 16 * 60_000;
/** A failed build is retried on request (saving the agent) at most this often: sessions on a broken one must not rebuild it each time. */
const ENV_RETRY_MIN_MS = 10 * 60_000;
/** How often the build asks the daemon whether the install ended (a request to its own container, a few ms). */
const ENV_STATUS_POLL_MS = 500;
/** The longest one `environmentAwait` call holds; the caller asks again until its own deadline. */
const ENV_AWAIT_MAX_MS = 60_000;
/**
 * How long a starting container may take to run the readiness probe and answer `/healthz`, from the image or from an
 * environment's snapshot. On the pilot some starts took the platform 13-51 s (an environment snapshot on a host that
 * had not seen it) or 32 s (the image) before our process ran; a 30 s deadline turned them into failures.
 */
export const CONTAINER_READY_TIMEOUT_MS = 120_000;
/** The whole readiness wait's bound past CONTAINER_READY_TIMEOUT_MS (its probes' own deadlines fire first). */
const READY_WAIT_SLACK_MS = 5_000;
/**
 * How long one container `destroy()` may take before its caller stops waiting. The platform's destroy has hung for
 * minutes (2026-12-02: a Workflow step timed out three times at 120 s; 2026-12-04: a failed start's destroy never
 * returned and wedged its boot, the bash command and the run). Past the deadline the destroy fails with
 * `504 container_destroy_timeout` and the container's orphan alarm retries it, so nothing waits on the platform forever.
 */
export const CONTAINER_DESTROY_DEADLINE_MS = 15_000;
/**
 * A caller's bound on a whole `prestart` (bind, start, readiness, and the destroy of a start that failed): longer than
 * every bound inside it, so it fires only when a platform call never returns (`504 container_start_timeout`).
 */
export const CONTAINER_PRESTART_DEADLINE_MS = CONTAINER_READY_TIMEOUT_MS + CONTAINER_DESTROY_DEADLINE_MS + 30_000;

/** A VM's environment: the key it was built under and the snapshot it boots from. */
export interface VmEnvironment { envKey: string; snapshotId: string }

interface EnvHolderRow {
  tenantId: string;
  envKey: string;
  spec: SandboxEnvironment;
  network: NetworkPolicy | null;
  /** The image and daemon protocol the snapshot was made with: another image (a deploy) needs a new build. */
  scope: string;
  state: SandboxEnvStatus["state"];
  snapshot?: { id: string; size: number };
  /** The system packages this environment's build installed, `name=version`. */
  systemPackages?: string[];
  /** The system packages' stage, done: the snapshot the tenant stage's container starts from. */
  systemBase?: { id: string; size: number };
  error?: SandboxEnvStatus["error"];
  updatedAt: number;
  buildStartedAt?: number;
  buildMs?: number;
  /** Where each stage's time went (SandboxEnvStatus.buildPhases). */
  buildPhases?: SandboxEnvBuildPhase[];
}

/** The holder of (tenant, environment): a CamelfsContainerDO that builds the snapshot in its own container. */
export function environmentHolderName(tenantId: string, envKey: string): string {
  return `env:${tenantId}:${envKey}`;
}
const BLOB_HEADERS = { "Cache-Control": "private, no-store" };
/** How long an upload ticket stays valid: the daemon starts its upload right after the lineage DO took it. */
const UPLOAD_TICKET_TTL_MS = 5 * 60_000;
/**
 * How long an upload ticket lives past its start: its daemon's own bound (30 s plus 1 s per MiB) and a whole retry after
 * a failed part upload, never less than UPLOAD_TICKET_TTL_MS.
 */
const uploadTicketTtlMs = (size: number) => Math.max(UPLOAD_TICKET_TTL_MS, 2 * (30_000 + Math.ceil(size / (1 << 20)) * 1000) + 60_000);
const uploadAnswer = (status: number, text = "") =>
  new Response(text, { status, headers: { ...BLOB_HEADERS, "Content-Type": "text/plain" } });
/**
 * 4: read-only workspaces; 5: environments (/env/install, `envKey` in the mount); 6: Claude Managed Agents' session
 * directory (sessionDir: /mnt/session) and `/workspace` as the workspace root; 7: Claude Managed Agents' memory store
 * mounts (memoryDir: /mnt/memory); 8: system packages (`system`, `stage`, `systemInstalled` in /env/install, `code` in
 * /env/status); 9: the environment's path layout (`layout` in /env/install, applied by every mount). The Worker
 * replaces a container on another daemon.
 */
export const DAEMON_PROTOCOL = 9;

/**
 * The batch blob endpoint, `POST http://camelfs.internal/objects/batch` with `{"hashes": [...]}`: at most
 * BLOB_BATCH_MAX_HASHES hashes, answered (with BLOB_BATCH_HEADER) as one frame per hash in the order asked: the
 * 64-character hash, `1` (served) or `0` (not served: missing, another lineage's, or left for a single fetch), a
 * big-endian uint64 length, and the bytes. A daemon prefetching a restored workspace takes many small blobs per
 * request instead of one (cfcontainer/prefetch.go). Every blob it serves is one this VM's lineage owns, as for a
 * single GET, and a foreign one is indistinguishable from a missing one.
 */
const BLOB_BATCH_PATH = "/objects/batch";
const BLOB_BATCH_HEADER = "X-Camelfs-Blob-Batch";
export const BLOB_BATCH_MAX_HASHES = 256;
/** The bytes one batch answer carries at most; blobs past it are not served, and the daemon fetches them alone. */
export const BLOB_BATCH_MAX_BYTES = 16 << 20;
/** R2 reads in flight for one batch (each is a subrequest of the container DO's invocation, at most MAX_HASHES). */
const BLOB_BATCH_R2_CONCURRENCY = 8;
/**
 * Ranged reads (objects.ts ChunkIndex, camelfsd cfcontainer/ranged.go): `GET http://camelfs.internal/objects/<hash>`
 * with `Range: bytes=<first>-<last>` answers 206 with those bytes of a blob this VM's lineage owns, and
 * `GET .../objects/<hash>/chunks` its chunk index (404: none; the daemon reads the blob whole). A range is at most
 * this long. A daemon asks for ranges only after it has the index, and checks every range against it.
 */
export const BLOB_RANGE_MAX_BYTES = 64 << 20;

/** Only the platform's outbound binding supplies props; HTTP callers cannot select a DO. */
export class CamelfsBlobGateway extends WorkerEntrypoint<Env, { containerId: string }> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const ns = this.env.CAMELFS_CONTAINER_DO;
    const notFound = () => new Response(null, { status: 404, headers: BLOB_HEADERS });
    if (url.origin !== `http://${BLOB_HOST}` || url.search || !ns || !this.ctx.props.containerId) return notFound();
    const stub = ns.get(ns.idFromString(this.ctx.props.containerId));
    const read = /^\/objects\/([a-f0-9]{64})$/.exec(url.pathname);
    if (request.method === "GET" && read) {
      // Ranged reads (BLOB_RANGE_MAX_BYTES): one `bytes=<first>-<last>` range of a blob that has a chunk index.
      const range = request.headers.get("Range");
      if (range !== null) {
        const m = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(range);
        const first = m ? Number(m[1]) : NaN, last = m ? Number(m[2]) : NaN;
        if (!m || last < first || last - first + 1 > BLOB_RANGE_MAX_BYTES) {
          return new Response("invalid range\n", { status: 416, headers: BLOB_HEADERS });
        }
        return stub.readBlobRange(read[1]!, first, last - first + 1);
      }
      return stub.readBlob(read[1]!);
    }
    const chunks = /^\/objects\/([a-f0-9]{64})\/chunks$/.exec(url.pathname);
    if (request.method === "GET" && chunks) return stub.readBlobChunkIndex(chunks[1]!);
    if (request.method === "POST" && url.pathname === BLOB_BATCH_PATH) {
      let hashes: unknown;
      try {
        const text = await readResponseTextBounded(new Response(request.body), 64 * 1024);
        hashes = (JSON.parse(text) as { hashes?: unknown }).hashes;
      } catch {
        hashes = undefined;
      }
      if (!Array.isArray(hashes) || hashes.length === 0 || hashes.length > BLOB_BATCH_MAX_HASHES ||
          !hashes.every((h) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h))) {
        return new Response("invalid blob batch\n", { status: 400, headers: { ...BLOB_HEADERS, [BLOB_BATCH_HEADER]: "1" } });
      }
      return stub.readBlobs(hashes as string[]);
    }
    // A collected file's bytes from the daemon (POST /delta_blob_upload), under a ticket the lineage DO took for it.
    const upload = /^\/uploads\/([a-f0-9]{64})$/.exec(url.pathname);
    if (request.method === "PUT" && upload && request.body) {
      const size = Number(request.headers.get("Content-Length") ?? "");
      const ticket = request.headers.get("X-Camelfs-Upload-Ticket") ?? "";
      return stub.receiveBlobUpload(upload[1]!, ticket, size, request.body);
    }
    // The same upload as concurrent parts (VerifiedPartUpload): POST .../parts begins it, PUT .../parts/<n> sends
    // part n, POST .../complete ends it, DELETE .../parts abandons it. A gateway or container DO without these answers
    // 404 (or fails), and the daemon sends the file whole.
    const parts = /^\/uploads\/([a-f0-9]{64})\/(parts|complete)(?:\/(\d{1,5}))?$/.exec(url.pathname);
    if (parts) {
      const ticket = request.headers.get("X-Camelfs-Upload-Ticket") ?? "";
      const [, hash, what, n] = parts;
      if (what === "parts" && n === undefined && request.method === "POST") {
        await request.body?.cancel().catch(() => {});
        try {
          return await stub.beginBlobPartUpload(hash!, ticket, Number(request.headers.get("X-Camelfs-Upload-Size") ?? ""));
        } catch (err) {
          // A container DO still on code from before part uploads (deferred code updates) has no such method; any
          // failure to begin is the same to the daemon: it sends the file whole.
          console.warn(JSON.stringify({ event: "camelfs_part_upload_begin_failed", error: String((err as Error)?.message ?? err).slice(0, 300) }));
          return notFound();
        }
      }
      if (what === "parts" && n !== undefined && request.method === "PUT" && request.body) {
        const body = request.body;
        return partRoute("part", () => stub.receiveBlobPart(hash!, ticket, Number(n), Number(request.headers.get("Content-Length") ?? ""), body), body);
      }
      if (what === "parts" && n === undefined && request.method === "DELETE") {
        return partRoute("abort", () => stub.abortBlobPartUpload(hash!, ticket), request.body);
      }
      if (what === "complete" && n === undefined && request.method === "POST") {
        await request.body?.cancel().catch(() => {});
        return partRoute("complete", () => stub.completeBlobPartUpload(hash!, ticket));
      }
    }
    return notFound();
  }
}

/** Whether `err` is a call to an RPC method the (deferred, older) container DO does not have. */
function isMissingRpcMethod(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err);
  return /does not implement|is not a function|no such method|has no method/i.test(msg);
}

/**
 * Runs one part-upload route of the gateway. A container DO still on code from before part uploads (deferred code
 * updates) has no such method: 404, as a missing route. Any other failure is 502 with its message: the daemon gives
 * the part upload up and sends the file whole either way, and the gateway never throws (a Worker 500).
 */
async function partRoute(route: string, call: () => Promise<Response>, body?: ReadableStream<Uint8Array> | null): Promise<Response> {
  try {
    return await call();
  } catch (err) {
    await body?.cancel().catch(() => {});
    const missing = isMissingRpcMethod(err);
    console.warn(JSON.stringify({ event: "camelfs_part_upload_route_failed", route, missing, error: String((err as Error)?.message ?? err).slice(0, 300) }));
    return missing
      ? new Response(null, { status: 404, headers: BLOB_HEADERS })
      : new Response("part upload failed\n", { status: 502, headers: { ...BLOB_HEADERS, "Content-Type": "text/plain" } });
  }
}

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
type EgressProps = { allowedHosts: string[] | null; blockedHosts?: string[]; secrets?: EgressSecretsProps };

/**
 * Why the gateway refuses `host` under a denylist (null: forward it). An exact, case-insensitive match, as OpenAI's
 * `network.blocked_domains`: a blocked host does not cover its subdomains.
 */
function deniedByBlocklist(host: string, blockedHosts: readonly string[]): string | null {
  const h = host.replace(/\.$/, "");
  return blockedHosts.includes(h) ? "host is in this environment's blocked hosts" : null;
}

/**
 * Every HTTP and HTTPS request a limited-network container makes lands here (`interceptAllOutboundHttp` and
 * `interceptOutboundHttps("*")` with the container's internet off). It forwards a request only when the URL's host
 * is allowed; the URL comes from the Host header, which the container controls, so that is what is checked (not the
 * TLS server name). Redirects go back to the container, whose next request is checked again. The allowed hosts come
 * from props, which only the platform's outbound binding supplies.
 */
export class CamelfsEgressGateway extends WorkerEntrypoint<Env, EgressProps> {
  async fetch(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return egressBlocked("?", "the request has no valid URL");
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "http:" && url.protocol !== "https:") return egressBlocked(host, "only HTTP and HTTPS can leave the sandbox");
    // null: an unrestricted VM routed here only for its vault variables (`egressWithSecrets`); any host is reachable.
    const allowedHosts = this.ctx.props.allowedHosts === undefined ? [] : this.ctx.props.allowedHosts;
    if (allowedHosts !== null) {
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return egressBlocked(host, "IP addresses are not allowed hosts");
      if (url.username || url.password) return egressBlocked(host, "URLs with credentials are not allowed");
      const blocked = this.ctx.props.blockedHosts;
      if (blocked && blocked.length > 0) {
        // A blocked host stays blocked whatever a vault credential allows: this runs before any substitution.
        const why = deniedByBlocklist(host, blocked);
        if (why) return egressBlocked(host, why);
      } else if (!hostMatches(host, allowedHosts)) {
        return egressBlocked(host, "host is not in this environment's allowed hosts");
      }
    }
    const secrets = this.ctx.props.secrets;
    if (!secrets?.bindings.length) return withoutHopByHop(await fetch(new Request(request, { redirect: "manual" })));
    return this.egressWithSecrets(request, secrets);
  }

  /**
   * A request of a VM with bound credentials (`lib/egress-secrets.ts`): each placeholder is replaced by its
   * credential's secret, read from the tenant now, only where the credential allows (host, headers, query, Basic or
   * body). When a placeholder must be replaced and cannot be, the request is not sent: the sandbox gets a 502. The
   * response is passed on unmodified except for signed AWS errors. Each use is counted in Analytics
   * Engine (never a value, never the URL's query).
   */
  private async egressWithSecrets(request: Request, secrets: EgressSecretsProps): Promise<Response> {
    const tenant = getTenantStub(this.env, secrets.tenantId);
    const out = await substituteEgressRequest(request, secrets.bindings, (bindings) =>
      resolveEgressCredentials(this.env, tenant, secrets.tenantId, bindings));
    if (out instanceof Response) return out;
    if (out.usage.length) recordCredentialUsage(this.env, secrets.tenantId, request.method, new URL(request.url).hostname, out.usage);
    try {
      const response = await fetch(out.request, { redirect: "manual" });
      // AWS error diagnostics can echo the canonical request, including the STS security token.
      if (response.status >= 400 && out.usage.some(u => u.location === "sigv4")) {
        await response.body?.cancel().catch(() => {});
        return new Response(null, { status: response.status, headers: { "Cache-Control": "no-store" } });
      }
      return withoutHopByHop(response);
    } catch (err) {
      // A streamed body stops at a placeholder whose credential is gone (EgressSubstitutionError): not sent whole.
      if (err instanceof Error && err.name === "EgressSubstitutionError") return egressSubstitutionFailed(err.message);
      // Anything else (DNS, TLS, a reset, a timeout) can carry the substituted URL, its query holding a secret: never
      // rethrown, logged or returned. The host and the error's class only.
      const host = new URL(request.url).hostname;
      const kind = err instanceof Error ? err.name.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "Error" : "unknown";
      console.error({ message: "egress fetch failed", host, error: kind });
      return egressFetchFailed(host);
    }
  }
}

/** The sandbox's answer when an upstream of a substituted request could not be reached: the host only. */
export function egressFetchFailed(host: string): Response {
  return new Response(`camelRun could not reach ${host} for this request (the connection failed). Nothing else is known.\n`, {
    status: 502,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Camelrun-Egress": "upstream_failed" },
  });
}

/** Where a limited-network container's interception CA is installed, world-readable, for the tenant's runtimes. */
export const EGRESS_CA_PATH = "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt";
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

interface EgressCaProbe { argv: string[]; code: string }

/** The daemon binary, the only program from the image that runs as root (it is static and ours). */
const DAEMON_BINARY = "/usr/local/bin/camelfs-cf-containerd";

/**
 * Adds the platform's interception CA to the system trust store (as root, before any tenant command runs), so HTTPS to
 * an allowed host verifies; it is the readiness probe of a limited-network container, so one that cannot trust the CA
 * fails to start rather than run half-broken. The daemon binary does what `update-ca-certificates` does for one added
 * certificate (the file under /usr/local/share/ca-certificates, its /etc/ssl/certs link and subject-hash link, the
 * bundle) in Go: no shell or tool from the image runs as root. A later `update-ca-certificates` in the sandbox keeps
 * it, since the certificate is installed where that command reads it.
 */
const EGRESS_CA_PROBE: EgressCaProbe = {
  code: "egress_ca_unavailable",
  argv: [DAEMON_BINARY, "install-egress-ca"],
};

/**
 * Shell environment for a limited-network VM: every HTTPS connection is terminated by the platform with the
 * interception CA, so the tools that keep their own CA bundle are pointed at the system one (which has it).
 */
export const LIMITED_EGRESS_SHELL_ENV: Readonly<Record<string, string>> = {
  SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
  CURL_CA_BUNDLE: SYSTEM_CA_BUNDLE,
  REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
  PIP_CERT: SYSTEM_CA_BUNDLE,
  GIT_SSL_CAINFO: SYSTEM_CA_BUNDLE,
  CARGO_HTTP_CAINFO: SYSTEM_CA_BUNDLE,
  npm_config_cafile: SYSTEM_CA_BUNDLE,
  NODE_EXTRA_CA_CERTS: EGRESS_CA_PATH,
};

/**
 * CamelfsContainerDO wraps a single Cloudflare Container (`ctx.container`)
 * running `camelfs-cf-containerd` on port 8080 under `scheduling_policy: "durable_object"`.
 *
 * Inside Cloudflare Containers (Linux 6.18+, uid=0, CAP_SYS_ADMIN, /dev/fuse, tmpfs, overlayfs),
 * `camelfs-cf-containerd` mounts a Read-Only Lazy FUSE lowerdir over HTTP blobs + an upperdir on
 * the container's ext4 disk + native kernel overlayfs (`rofuse_kernel_overlay_disk`; a 512 MiB tmpfs
 * upper, `rofuse_kernel_overlay_tmpfs`, where the disk cannot hold it), with zero FUSE write syscalls.
 *
 * The lineage DO owns the VM lifecycle and stops the container explicitly. This DO only guards
 * against the container outliving that: every proxied call re-arms an idle alarm, and a container
 * that nobody has addressed for CONTAINER_ORPHAN_IDLE_MS is destroyed. A VM's own reaper runs on
 * its lineage DO with a 60 s default idle timeout, so a container silent for this long has lost
 * its owner (a failed mount, a lost VM row, a swallowed destroy).
 */
const CONTAINER_ORPHAN_IDLE_MS = 10 * 60_000;
const CONTAINER_ORPHAN_DESTROY_RETRY_MS = 60_000;
/** A call does not rewrite an armed orphan alarm that is at most this much earlier than it would set. */
const CONTAINER_ORPHAN_REARM_SLACK_MS = 60_000;

/** Which role this DO plays besides a VM container: "environment" (an environment holder); unset for a VM. */
const ROLE_KEY = "role-v1";

/** Default bound on one proxied daemon call; execs pass their own (timeout + grace). */
const PROXY_DEFAULT_TIMEOUT_MS = 90_000;
export const PROXY_MAX_TIMEOUT_MS = 20 * 60_000;
/** Marshalling grace an exec call gets on top of the command's own timeout. */
export const EXEC_CALL_GRACE_MS = 30_000;

export class CamelfsContainerDO extends DurableObject<Env> {
  private readonly port = 8080;
  private starting?: Promise<Awaited<ReturnType<CamelfsContainerDO["startContainer"]>>>;
  private blobInterceptorRegistered = false;
  /** The orphan alarm this instance last armed (null: unknown, e.g. after an eviction); see armOrphanAlarm. */
  private orphanAlarmAt: number | null = null;
  /** CONTAINER_DESTROY_DEADLINE_MS; an instance field so a test can shorten it. */
  protected destroyDeadlineMs = CONTAINER_DESTROY_DEADLINE_MS;
  /** CONTAINER_READY_TIMEOUT_MS; an instance field so a test can shorten it. */
  protected readyTimeoutMs = CONTAINER_READY_TIMEOUT_MS;
  protected readyWaitSlackMs = READY_WAIT_SLACK_MS;
  /** Environment build poll interval and transient apt-retry controls; instance fields so tests can shorten them. */
  protected envStatusPollMs = ENV_STATUS_POLL_MS;
  protected envTransientMaxAttempts = ENV_TRANSIENT_MAX_ATTEMPTS;
  protected envTransientRetryBaseMs = ENV_TRANSIENT_RETRY_BASE_MS;
  /** transfer-window.ts: whether this object already scheduled its reset. */
  private readonly bindingPending: { abortScheduled?: boolean } = {};

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // One point per activation (lib/isolate-first.ts): whether this container object was its isolate's first.
    recordCamelRunAnalytics(env, { event: "camelfs_do_activation", tenantId: "", agentId: "container", isolateFirst: claimIsolateFirst(), objectFirst: true });
  }

  /**
   * Called by the trusted Worker, never by a request originating inside the container. Binds this container to one VM
   * (and so one lineage) for its whole life: a container is single-use, and a second VM is refused. `network` fixes the
   * VM's egress for the container's whole life (every start reads it).
   */
  async initializeLineage(
    vmId: string,
    network?: NetworkPolicy | null,
    environment?: VmEnvironment | null,
    size?: VmSize | null,
    secrets?: EgressSecretsProps | null,
  ): Promise<{ egressKey: string; envKey: string; sizeKey: string }> {
    // Woken on a version without its bindings (a script transfer between steps 3 and 4): refused before anything is
    // bound, and reset so the next call wakes on the newest version (transfer-window.ts).
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "initializeLineage");
    const ns = this.env.CAMELFS_CONTAINER_DO;
    const lineage = decodeVmLineage(vmId);
    if (!lineage || !ns || !this.ctx.id.equals(ns.idFromName(vmId))) {
      throw new ApiError(400, "invalid_vm", "VM identity does not match this container");
    }
    const bound = await this.ctx.storage.get<string>("bound-vm-v1");
    if (bound && bound !== vmId) {
      throw new ApiError(409, "container_already_used", "A container serves one VM only; this one already served another");
    }
    const egress = network ? sandboxEgress(network) : null;
    if (size !== undefined && size !== null && !isVmSize(size)) throw invalidInstanceType("size");
    // The deployment's default runs anywhere; another size needs CAMELFS_VM_SIZES=on.
    if (size && size !== deploymentVmSize(this.env) && !vmSizesSupported(this.env)) {
      throw new ApiError(501, "instance_type_unsupported", "This camelfs deployment cannot start a VM at a chosen instance type (CAMELFS_VM_SIZES is not on)");
    }
    const bindings = normalizeEgressSecrets(secrets?.bindings);
    if (bindings && !secrets?.tenantId) throw new ApiError(400, "invalid_vm", "Vault variables need the VM's tenant");
    const secretsBound: EgressSecretsProps | null = bindings ? { tenantId: secrets!.tenantId, bindings } : null;
    const boundEnv = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
    if (bound && (boundEnv?.envKey ?? "") !== (environment?.envKey ?? "")) {
      throw new ApiError(409, "vm_environment_changed", "A VM's environment cannot change; boot a new VM");
    }
    if (bound && size !== undefined && vmSizeKey(await this.boundSize()) !== vmSizeKey(size)) {
      throw new ApiError(409, "vm_instance_type_changed", "A VM's instance type cannot change; boot a new VM");
    }
    const previous = await this.ctx.storage.get<string>("blob-lineage-v1");
    if (previous && previous !== lineage) throw new Error("Container lineage cannot change");
    if (bound && egressKeyWithSecrets(sandboxEgressKey(await this.egress()), (await this.egressSecrets())?.bindings) !== egressKeyWithSecrets(sandboxEgressKey(egress), secretsBound?.bindings)) {
      throw new ApiError(409, "vm_network_changed", "A VM's network policy and vault variables cannot change; boot a new VM");
    }
    if (bound && secretsBound && (await this.egressSecrets())?.tenantId !== secretsBound.tenantId) {
      throw new ApiError(409, "vm_network_changed", "A VM's vault variables belong to its tenant");
    }
    if (!previous) await this.ctx.storage.put("blob-lineage-v1", lineage);
    if (!bound) {
      await this.ctx.storage.put({
        "bound-vm-v1": vmId,
        [NETWORK_KEY]: egress ? egress.allowedHosts : null,
        ...(egress?.blockedHosts?.length ? { [BLOCKED_KEY]: egress.blockedHosts } : {}),
        ...(environment ? { [ENV_BIND_KEY]: environment } : {}),
        ...(size ? { [SIZE_BIND_KEY]: size } : {}),
        ...(secretsBound ? { [EGRESS_SECRETS_KEY]: secretsBound } : {}),
      });
    }
    // The egress, environment and size this container will start with, echoed so the caller can confirm them
    // (lib/sandbox-policy.ts). A caller that names no size confirms only what it names.
    const env = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
    return {
      egressKey: egressKeyWithSecrets(sandboxEgressKey(await this.egress()), (await this.egressSecrets())?.bindings),
      envKey: env?.envKey ?? "",
      sizeKey: vmSizeKey(await this.boundSize()),
    };
  }

  /**
   * Binds this container to its VM (`initializeLineage`) and starts it, without mounting: a cold boot calls it at the
   * start of the boot, so the container starts while the lineage takes its lease, flushes its outbox and admits the
   * VM, and the `/mount` that follows finds it running. The egress is fixed by the binding before the container
   * starts, so a limited VM's container never runs with open egress. Under the local daemon override (tests) it only
   * binds. A failed start destroys the container (`startContainer`).
   */
  async prestart(
    vmId: string,
    network?: NetworkPolicy | null,
    environment?: VmEnvironment | null,
    size?: VmSize | null,
    secrets?: EgressSecretsProps | null,
  ): Promise<{
    egressKey: string;
    envKey: string;
    sizeKey: string;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
    /** When this DO began the call (its clock), and how long the binding took: the boot logs the hop into it. */
    enteredAt: number;
    initMs: number;
  }> {
    const enteredAt = Date.now();
    const { egressKey, envKey, sizeKey } = await this.initializeLineage(vmId, network, environment, size, secrets);
    const initMs = Date.now() - enteredAt;
    if (this.env.CAMELFS_CONTAINER_URL) return { egressKey, envKey, sizeKey, coldStarted: false, bootMs: 0, execReadyMs: 0, enteredAt, initMs };
    await this.armOrphanAlarm();
    const { coldStarted, bootMs, execReadyMs } = await this.ensureStarted();
    await this.armOrphanAlarm();
    return { egressKey, envKey, sizeKey, coldStarted, bootMs, execReadyMs, enteredAt, initMs };
  }

  /** The size this VM's container starts at, or null for the deployment's instance type. */
  private async boundSize(): Promise<VmSize | null> {
    const size = await this.ctx.storage.get<unknown>(SIZE_BIND_KEY);
    if (size == null) return null;
    if (!isVmSize(size)) throw invalidInstanceType("bound size");
    return size;
  }

  /** What this VM's egress gateway enforces (its allowed hosts, or a denylist's blocked hosts), or null for unrestricted. */
  private async egress(): Promise<SandboxEgress | null> {
    const allowedHosts = (await this.ctx.storage.get<string[] | null>(NETWORK_KEY)) ?? null;
    if (allowedHosts === null) return null;
    const blockedHosts = await this.ctx.storage.get<string[]>(BLOCKED_KEY);
    return blockedHosts?.length ? { allowedHosts: [], blockedHosts } : { allowedHosts };
  }

  /** Stores the egress a container of this DO starts with (the environment build's, which changes per stage). */
  private async putEgress(egress: SandboxEgress | null): Promise<void> {
    await this.ctx.storage.put(NETWORK_KEY, egress ? egress.allowedHosts : null);
    if (egress?.blockedHosts?.length) await this.ctx.storage.put(BLOCKED_KEY, egress.blockedHosts);
    else await this.ctx.storage.delete(BLOCKED_KEY);
  }

  /** The VM's vault environment variables, or null for none. */
  private async egressSecrets(): Promise<EgressSecretsProps | null> {
    return (await this.ctx.storage.get<EgressSecretsProps>(EGRESS_SECRETS_KEY)) ?? null;
  }

  /**
   * Limited egress: the container's internet is off and every HTTP (port 80) and HTTPS (port 443) request goes to
   * CamelfsEgressGateway. Registered after the blob host so `camelfs.internal` keeps its own handler. HTTPS
   * intercepts must exist before start() so the platform writes the interception CA the container trusts.
   */
  protected async interceptEgress(
    container: Pick<Container, "interceptAllOutboundHttp" | "interceptOutboundHttps">,
    egress: SandboxEgress | null,
    secrets: EgressSecretsProps | null = null,
  ): Promise<void> {
    // egress null: an unrestricted VM routed through the gateway only for its vault variables.
    const props: EgressProps = {
      allowedHosts: egress ? egress.allowedHosts : null,
      ...(egress?.blockedHosts?.length ? { blockedHosts: egress.blockedHosts } : {}),
      ...(secrets ? { secrets } : {}),
    };
    const gateway = this.ctx.exports.CamelfsEgressGateway({ props });
    // Unrestricted with vault variables: only HTTPS goes through the gateway (secrets are never put in plain HTTP);
    // everything else leaves as before.
    if (egress) await container.interceptAllOutboundHttp(gateway);
    await container.interceptOutboundHttps("*", gateway);
  }

  /** A protected hook also lets local tests exercise the real loopback binding without a VM. */
  protected async interceptBlobRequests(container: Pick<Container, "interceptOutboundHttp">): Promise<void> {
    await container.interceptOutboundHttp(BLOB_HOST, this.ctx.exports.CamelfsBlobGateway({
      props: { containerId: this.ctx.id.toString() },
    }));
  }

  /**
   * Upload tickets the lineage DO took (takeBlobUpload), by ticket: the one object each may store, and until when. In
   * memory: a ticket outlives neither this instance nor UPLOAD_TICKET_TTL_MS, and a lost one only fails that upload
   * (the lineage DO then reads the blob through /delta_blob).
   */
  private uploadTickets = new Map<string, { hash: string; size: number; expiresAt: number; partBegun?: boolean }>();

  /**
   * Called by the trusted lineage DO, never from inside the container: lets this container's daemon upload one
   * collected file, `size` bytes claimed to hash to `hash`. The ticket travels to the daemon over the control channel,
   * which the tenant cannot read, so a tenant process cannot store objects through the gateway. The bytes are still
   * verified on arrival (storeVerifiedBlob): the ticket limits who uploads, never what is trusted.
   */
  async takeBlobUpload(hash: string, size: number): Promise<{ ticket: string }> {
    if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(size) || size < 0) {
      throw new ApiError(400, "invalid_request", "an upload names a 64-hex object hash and its size");
    }
    const now = Date.now();
    for (const [t, v] of this.uploadTickets) {
      if (v.expiresAt > now) continue;
      this.uploadTickets.delete(t);
      this.ctx.waitUntil(this.dropPartUpload(t, "the upload ticket expired"));
    }
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const ticket = `upl_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    this.uploadTickets.set(ticket, { hash, size, expiresAt: now + uploadTicketTtlMs(size) });
    return { ticket };
  }

  /** The gateway's PUT /uploads/<hash>: stores the bytes when the ticket names exactly this object and they verify. */
  async receiveBlobUpload(hash: string, ticket: string, size: number, body: ReadableStream<Uint8Array>): Promise<Response> {
    const answer = (status: number, text = "") => new Response(text, { status, headers: { ...BLOB_HEADERS, "Content-Type": "text/plain" } });
    const t = this.uploadTickets.get(ticket);
    if (!t || t.expiresAt <= Date.now() || t.hash !== hash || t.size !== size) {
      await body.cancel().catch(() => {});
      return answer(403, "no upload ticket for this object");
    }
    if (!this.env.CAMELFS_BUCKET) {
      await body.cancel().catch(() => {});
      return answer(503, "CAMELFS_BUCKET is not configured");
    }
    // A whole upload under a ticket replaces its part upload, if one is open (the daemon's fallback).
    await this.dropPartUpload(ticket, "replaced by a whole upload");
    try {
      const stored = await storeVerifiedBlob(this.env.CAMELFS_BUCKET, hash, size, body);
      this.uploadTickets.delete(ticket); // used: a ticket stores one object once (a refused upload may retry)
      return answer(stored === "stored" ? 201 : 200, stored);
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) return answer(422, err.message);
      throw err;
    }
  }

  /**
   * The open part upload (at most one per container DO: the lineage DO sends its large blobs one at a time, and a
   * second begin is refused as busy, so that file goes whole). It holds at most PART_UPLOAD_IN_FLIGHT parts.
   */
  private partUpload: { ticket: string; upload: VerifiedPartUpload | null } | null = null;

  /**
   * Aborts the open part upload of `ticket`, if any, and waits for its R2 upload to be aborted. The slot stays taken
   * until then (its part puts in flight still hold their bytes), so no other part upload begins meanwhile; the abort
   * is registered with waitUntil, so a caller that goes away does not cut it off.
   */
  private async dropPartUpload(ticket: string, why: string): Promise<void> {
    const open = this.partUpload;
    if (!open || open.ticket !== ticket) return;
    if (!open.upload) {
      // Still beginning: beginBlobPartUpload sees the slot gone and aborts what it began.
      this.partUpload = null;
      return;
    }
    await this.settlePartUpload(open.upload.abort(why), open.upload);
  }

  /** Waits (under waitUntil) for a part upload's abort or end, then frees the slot if it still holds that upload. */
  private async settlePartUpload(done: Promise<void>, u: VerifiedPartUpload): Promise<void> {
    this.ctx.waitUntil(done);
    try {
      await done;
    } finally {
      if (this.partUpload?.upload === u) this.partUpload = null;
    }
  }

  /** The open part upload of `ticket` for `hash`, or the answer that refuses it. An expired ticket aborts it. */
  private partUploadFor(hash: string, ticket: string): VerifiedPartUpload | Response {
    const open = this.partUpload;
    const u = open?.ticket === ticket ? open.upload : null;
    if (!u || u.hash !== hash) return uploadAnswer(403, "no part upload under this ticket");
    const t = this.uploadTickets.get(ticket);
    if (!t || t.expiresAt <= Date.now()) {
      this.ctx.waitUntil(this.dropPartUpload(ticket, "the upload ticket expired"));
      return uploadAnswer(403, "the upload ticket expired");
    }
    return u;
  }

  /** POST /uploads/<hash>/parts: begins the part upload of a ticket for exactly (hash, size), once. */
  async beginBlobPartUpload(hash: string, ticket: string, size: number): Promise<Response> {
    const t = this.uploadTickets.get(ticket);
    if (!t || t.expiresAt <= Date.now() || t.hash !== hash || t.size !== size) return uploadAnswer(403, "no upload ticket for this object");
    if (t.partBegun) return uploadAnswer(409, "this ticket began a part upload already; send the file whole");
    if (!this.env.CAMELFS_BUCKET) return uploadAnswer(503, "CAMELFS_BUCKET is not configured");
    if (size <= VERIFIED_BLOB_PART_BYTES) return uploadAnswer(400, `a part upload is for files over ${VERIFIED_BLOB_PART_BYTES} bytes`);
    if (this.partUpload) return uploadAnswer(503, "another part upload is open; send the file whole");
    t.partBegun = true; // one begin per ticket (its fallback is a whole upload); goes with the ticket
    const slot = { ticket, upload: null as VerifiedPartUpload | null };
    this.partUpload = slot; // taken before the awaits below: a concurrent begin is busy
    let u: VerifiedPartUpload | "exists";
    try {
      u = await VerifiedPartUpload.begin(this.env.CAMELFS_BUCKET, hash, size);
    } catch (err) {
      if (this.partUpload === slot) this.partUpload = null;
      throw err;
    }
    if (u === "exists") {
      if (this.partUpload === slot) this.partUpload = null;
      this.uploadTickets.delete(ticket);
      return uploadAnswer(200, "exists");
    }
    if (this.partUpload !== slot || !this.uploadTickets.has(ticket)) {
      // Dropped meanwhile (a whole upload under this ticket, or the ticket went): nothing may stay open.
      if (this.partUpload === slot) this.partUpload = null;
      await u.abort("dropped while it began");
      return uploadAnswer(409, "the part upload was dropped");
    }
    slot.upload = u;
    return new Response(JSON.stringify({ partBytes: u.partBytes, parts: u.parts, inFlight: PART_UPLOAD_IN_FLIGHT }), {
      status: 201,
      headers: { ...BLOB_HEADERS, "Content-Type": "application/json" },
    });
  }

  /** PUT /uploads/<hash>/parts/<n>: one part, answered once it is put and hashed. Any refusal fails the upload. */
  async receiveBlobPart(hash: string, ticket: string, n: number, length: number, body: ReadableStream<Uint8Array>): Promise<Response> {
    const u = this.partUploadFor(hash, ticket);
    if (u instanceof Response) {
      await body.cancel().catch(() => {});
      return u;
    }
    if (!Number.isSafeInteger(n) || n < 1 || n > u.parts || length !== u.partLength(n)) {
      await body.cancel().catch(() => {});
      await this.dropPartUpload(ticket, `part ${n} has a wrong number or length`);
      return uploadAnswer(422, `part ${n} of ${u.parts} must be ${n >= 1 && n <= u.parts ? u.partLength(n) : 0} bytes`);
    }
    try {
      await u.part(n, body);
      return uploadAnswer(200, "ok");
    } catch (err) {
      // Its abort (memoized; after a running complete() settles, it waits for that instead).
      await this.settlePartUpload(u.abort("a part or complete was refused"), u);
      if (err instanceof ApiError && err.status < 500) return uploadAnswer(err.status, err.message);
      throw err;
    }
  }

  /** POST /uploads/<hash>/complete: makes the object visible once every part arrived and the bytes verified. */
  async completeBlobPartUpload(hash: string, ticket: string): Promise<Response> {
    const u = this.partUploadFor(hash, ticket);
    if (u instanceof Response) return u;
    try {
      await u.complete();
      this.uploadTickets.delete(ticket); // used; a refused upload keeps its ticket for a whole retry
      if (this.partUpload?.upload === u) this.partUpload = null;
      return uploadAnswer(201, "stored");
    } catch (err) {
      // Its abort (memoized; after a running complete() settles, it waits for that instead).
      await this.settlePartUpload(u.abort("a part or complete was refused"), u);
      if (err instanceof ApiError && err.status < 500) return uploadAnswer(err.status, err.message);
      throw err;
    }
  }

  /** DELETE /uploads/<hash>/parts: the daemon gave up (it keeps the ticket for a whole upload). Also past expiry. */
  async abortBlobPartUpload(hash: string, ticket: string): Promise<Response> {
    const open = this.partUpload;
    if (!open || open.ticket !== ticket || (open.upload && open.upload.hash !== hash)) return uploadAnswer(200, "nothing open");
    await this.dropPartUpload(ticket, "abandoned by the daemon");
    return uploadAnswer(200, "aborted");
  }

  async readBlob(hash: string): Promise<Response> {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "readBlob");
    const missing = () => new Response(null, { status: 404, headers: BLOB_HEADERS });
    if (!/^[a-f0-9]{64}$/.test(hash)) return missing();
    const lineage = await this.ctx.storage.get<string>("blob-lineage-v1");
    if (!lineage) return missing();
    const lineages = this.env.CAMELFS_LINEAGE_DO;
    if (!lineages) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_LINEAGE_DO is not configured");
    const owned = await lineages.get(lineages.idFromName(lineage)).readOwnedBlob(hash);
    if (!owned.owned) return missing();
    // Not yet flushed to R2 (a boot no longer waits for that), or hot in the lineage: its bytes came with the answer.
    if (owned.data) {
      return new Response(owned.data, {
        headers: { ...BLOB_HEADERS, "Content-Type": "application/octet-stream", ETag: `"${hash}"` },
      });
    }
    if (!this.env.CAMELFS_BUCKET) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET is not configured");
    // A blob stored by camelRun (its kind in the metadata) streams from R2: a file up to the per-file checkpoint limit
    // (512 MiB) never sits whole in this object's memory. An older object without metadata may be a packed legacy
    // copy, which getObject unpacks in memory.
    const bucket = this.env.CAMELFS_BUCKET;
    const obj = await bucket.get(objectKey(hash));
    if (!obj) return missing();
    if (obj.customMetadata?.kind === "blob") {
      this.noteOwnedInR2(hash);
      let body: ReadableStream<Uint8Array> = obj.body;
      // A large blob from before chunk indexes gets one from this read: its bytes are hashed as they stream to the
      // daemon, and the index is stored only when they verify. The daemon's next mount then reads it in ranges.
      if (obj.size >= CHUNK_INDEX_MIN_BYTES && !(await bucket.head(chunkIndexKey(hash)).catch(() => null))) {
        body = body.pipeThrough(chunkIndexingStream(hash, obj.size, (index) => {
          this.ctx.waitUntil(putChunkIndex(bucket, index).then((ok) => {
            if (ok) console.log(JSON.stringify({ event: "camelfs_chunk_index_backfilled", hash, size: obj.size }));
          }));
        }));
      }
      return new Response(body, {
        headers: {
          ...BLOB_HEADERS,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(obj.size),
          ETag: `"${hash}"`,
        },
      });
    }
    await obj.body.cancel().catch(() => {});
    try {
      const { data } = await getObject(this.env.CAMELFS_BUCKET, hash, "blob");
      return new Response(data, {
        headers: { ...BLOB_HEADERS, "Content-Type": "application/octet-stream", ETag: `"${hash}"` },
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return missing();
      throw err;
    }
  }

  /**
   * Blobs this VM's lineage owns that live in R2 (not in the lineage DO), learned from a lineage answer; a ranged read
   * of one needs no lineage call per range. In memory, bounded; an object is content-addressed and an ownership the
   * lineage granted this VM is not withdrawn while the VM runs.
   */
  private ownedInR2 = new Set<string>();
  /** Sizes of blobs (kind `blob`) served in ranges, from one R2 head each. */
  private rangedBlobSizes = new Map<string, number>();

  /** Whether this VM's lineage owns `hash` and R2 (not the lineage DO) holds it: the blobs ranged reads serve. */
  private async ownedR2Blob(hash: string): Promise<boolean> {
    if (this.ownedInR2.has(hash)) return true;
    const lineage = await this.ctx.storage.get<string>("blob-lineage-v1");
    const lineages = this.env.CAMELFS_LINEAGE_DO;
    if (!lineage || !lineages) return false;
    const owned = await lineages.get(lineages.idFromName(lineage)).readOwnedBlob(hash);
    if (!owned.owned || owned.data) return false; // held by the lineage DO: small or unflushed, read whole
    this.noteOwnedInR2(hash);
    return true;
  }

  private noteOwnedInR2(hash: string): void {
    if (this.ownedInR2.size >= 4096) this.ownedInR2.clear();
    this.ownedInR2.add(hash);
  }

  /** The gateway's `GET /objects/<hash>/chunks`: the blob's chunk index (objects.ts ChunkIndex), or 404 for none. */
  async readBlobChunkIndex(hash: string): Promise<Response> {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "readBlobChunkIndex");
    const missing = () => new Response(null, { status: 404, headers: BLOB_HEADERS });
    const bucket = this.env.CAMELFS_BUCKET;
    if (!/^[a-f0-9]{64}$/.test(hash) || !bucket || !(await this.ownedR2Blob(hash))) return missing();
    const obj = await bucket.get(chunkIndexKey(hash));
    if (!obj) return missing();
    return new Response(obj.body, { headers: { ...BLOB_HEADERS, "Content-Type": "application/json" } });
  }

  /**
   * The gateway's ranged `GET /objects/<hash>`: `length` bytes at `offset` of a blob this VM's lineage owns, streamed
   * from R2 (206). Only objects stored by camelRun (kind `blob`) are served in ranges: an older packed legacy copy's
   * bytes are not the blob's (and such an object has no chunk index, so no daemon asks).
   */
  async readBlobRange(hash: string, offset: number, length: number): Promise<Response> {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "readBlobRange");
    const missing = () => new Response(null, { status: 404, headers: BLOB_HEADERS });
    const bucket = this.env.CAMELFS_BUCKET;
    if (!/^[a-f0-9]{64}$/.test(hash) || !bucket || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < 0 || length < 1 || length > BLOB_RANGE_MAX_BYTES || !(await this.ownedR2Blob(hash))) {
      return missing();
    }
    let size = this.rangedBlobSizes.get(hash);
    if (size === undefined) {
      const head = await bucket.head(objectKey(hash));
      if (!head || head.customMetadata?.kind !== "blob") return missing();
      if (this.rangedBlobSizes.size >= 4096) this.rangedBlobSizes.clear();
      this.rangedBlobSizes.set(hash, size = head.size);
    }
    if (offset + length > size) {
      return new Response(null, { status: 416, headers: { ...BLOB_HEADERS, "Content-Range": `bytes */${size}` } });
    }
    const obj = await bucket.get(objectKey(hash), { range: { offset, length } });
    if (!obj || !("body" in obj)) return missing();
    return new Response(obj.body, {
      status: 206,
      headers: {
        ...BLOB_HEADERS,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(length),
        "Content-Range": `bytes ${offset}-${offset + length - 1}/${size}`,
        ETag: `"${hash}"`,
      },
    });
  }

  /** The batch form of `readBlob` (BLOB_BATCH_PATH): one lineage call, then R2 for what the lineage does not hold. */
  async readBlobs(hashes: string[]): Promise<Response> {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "readBlobs");
    hashes = hashes.slice(0, BLOB_BATCH_MAX_HASHES).filter((h) => /^[a-f0-9]{64}$/.test(h));
    const served: Array<Uint8Array | null> = hashes.map(() => null);
    const lineage = await this.ctx.storage.get<string>("blob-lineage-v1");
    const lineages = this.env.CAMELFS_LINEAGE_DO;
    if (lineage && lineages) {
      let owned: Array<{ owned: boolean; data?: Uint8Array; skip?: boolean }> | null = null;
      try {
        owned = await lineages.get(lineages.idFromName(lineage)).readOwnedBlobs(hashes, BLOB_BATCH_MAX_BYTES);
      } catch (err) {
        // A lineage DO still on code from before the batch read (a deploy in progress): nothing is served here, and
        // the daemon fetches each blob alone.
        console.warn(JSON.stringify({ event: "camelfs_blob_batch_lineage_failed", error: String((err as Error)?.message ?? err).slice(0, 300) }));
      }
      let budget = BLOB_BATCH_MAX_BYTES;
      const fromR2: number[] = [];
      owned?.forEach((o, i) => {
        if (!o.owned || o.skip || i >= hashes.length) return;
        if (o.data) {
          served[i] = o.data;
          budget -= o.data.byteLength;
        } else {
          fromR2.push(i);
        }
      });
      const bucket = this.env.CAMELFS_BUCKET;
      if (bucket && fromR2.length) {
        let next = 0;
        const worker = async () => {
          while (next < fromR2.length && budget > 0) {
            const i = fromR2[next++]!;
            try {
              const { data } = await getObject(bucket, hashes[i]!, "blob");
              if (data.byteLength <= budget) {
                served[i] = data;
                budget -= data.byteLength;
              }
            } catch {
              // Not served: the daemon's single fetch answers it (and reports its error).
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(BLOB_BATCH_R2_CONCURRENCY, fromR2.length) }, worker));
      }
    }
    let total = 0;
    for (const d of served) total += 73 + (d?.byteLength ?? 0);
    const body = new Uint8Array(total);
    const view = new DataView(body.buffer);
    const ascii = new TextEncoder();
    let at = 0;
    hashes.forEach((hash, i) => {
      const d = served[i];
      body.set(ascii.encode(hash), at);
      body[at + 64] = d ? 0x31 : 0x30;
      view.setBigUint64(at + 65, BigInt(d?.byteLength ?? 0));
      at += 73;
      if (d) {
        body.set(d, at);
        at += d.byteLength;
      }
    });
    return new Response(body, {
      headers: { ...BLOB_HEADERS, "Content-Type": "application/octet-stream", [BLOB_BATCH_HEADER]: "1" },
    });
  }

  private ensureStarted() {
    if (!this.starting) {
      this.starting = this.startContainer().finally(() => { this.starting = undefined; });
    }
    return this.starting;
  }

  private async startContainer(): Promise<{
    controlToken: string;
    container: Container;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
  }> {
    const container = this.ctx.container;
    if (!container) {
      throw new ApiError(500, "container_unavailable", "ctx.container is not bound on CamelfsContainerDO");
    }
    const t0 = Date.now();
    let controlToken = await this.ctx.storage.get<string>("daemon-control-token-v1");
    const protocol = await this.ctx.storage.get<number>("daemon-protocol");
    // A container started by older code (no token, or another daemon protocol) is replaced.
    if (container.running && (!controlToken || protocol !== DAEMON_PROTOCOL)) await this.boundedDestroy(container);
    const egress = await this.egress();
    const secrets = await this.egressSecrets();
    const egressKey = egressKeyWithSecrets(sandboxEgressKey(egress), secrets?.bindings);
    // Limited egress or vault variables: HTTPS is intercepted, so the container must trust the platform's CA.
    const intercepted = egress !== null || secrets !== null;
    // A container started under other egress settings (enableInternet is fixed at start) is replaced.
    if (container.running && (await this.ctx.storage.get<string>(STARTED_EGRESS_KEY) ?? "") !== egressKey) {
      await this.boundedDestroy(container);
    }
    // Destroy clears interception. Install after any stop and again after a DO code update.
    // Only the platform supplies this DO's identity; VM requests cannot change it.
    if (!container.running || !this.blobInterceptorRegistered) {
      await this.interceptBlobRequests(container);
      if (intercepted) await this.interceptEgress(container, egress, secrets);
      this.blobInterceptorRegistered = true;
    }
    if (!container.running) {
      await this.ctx.storage.delete("daemon-protocol");
      controlToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
      await this.ctx.storage.put("daemon-control-token-v1", controlToken);
      const imageRef = this.imageRef();
      const startOpts: Record<string, unknown> = {
        // Limited egress: nothing leaves but what an intercept handles (no other protocol, no raw IP, and DNS answers
        // only intercepted names).
        enableInternet: egress === null,
        env: { CAMELFS_DAEMON_TOKEN: controlToken },
      };
      const environment = await this.ctx.storage.get<VmEnvironment>(ENV_BIND_KEY);
      const buildBase = environment ? undefined : await this.ctx.storage.get<{ id: string }>(ENV_BUILD_BASE_KEY);
      const bootFrom: "environment" | "image" = environment || buildBase ? "environment" : "image";
      if (environment) {
        // An environment's VM boots from its snapshot, never from the bare image (the platform takes one or the other).
        startOpts.containerSnapshot = { id: environment.snapshotId };
      } else if (buildBase) {
        // An environment's tenant stage continues from its system packages' snapshot.
        startOpts.containerSnapshot = { id: buildBase.id };
      } else if (imageRef) {
        startOpts.image = imageRef;
      }
      // The VM's own instance type (lib/vm-size.ts), else the deployment's: the durable_object policy sizes each start.
      const instanceType = vmStartInstance(await this.boundSize(), this.env);
      startOpts.instance = instanceType;
      container.start(startOpts as Parameters<Container["start"]>[0]);
      await this.ctx.storage.put(STARTED_EGRESS_KEY, egressKey);

      try {
        // Limited egress: the readiness probe is the CA install itself, so the container is trusted before the daemon
        // counts as ready and the boot pays one exec round trip, not two.
        const execReadyMs = await this.waitForDaemon(container, t0, controlToken, intercepted ? EGRESS_CA_PROBE : null);
        controlToken = await this.rotateControlToken(container, controlToken);
        await this.ctx.storage.put("daemon-protocol", DAEMON_PROTOCOL);
        const bootMs = Date.now() - t0;
        // Cold-start latency (container.start to an authenticated daemon /healthz): the largest part of a first bash
        // command. execReadyMs is when the platform first ran a process in the container.
        console.log(JSON.stringify({
          event: "camelfs_container_start",
          vmId: this.ctx.id.name ?? null,
          instance: instanceType,
          ...(environment ? { envKey: environment.envKey, fromSnapshot: true } : {}),
          bootFrom,
          bootMs,
          execReadyMs,
          healthzMs: bootMs - execReadyMs,
        }));
        return { container, controlToken, coldStarted: true, bootMs, execReadyMs };
      } catch (err) {
        console.warn(JSON.stringify({
          event: "camelfs_container_start_failed",
          vmId: this.ctx.id.name ?? null,
          instance: instanceType,
          bootFrom,
          elapsedMs: Date.now() - t0,
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        }));
        // start() already ran: a container that never answered is still billed until destroyed.
        await this.destroyContainer().catch((destroyErr) => {
          console.error("camelfs container: destroy after failed start", destroyErr);
        });
        throw err;
      }
    }
    return { container, controlToken: controlToken!, coldStarted: false, bootMs: 0, execReadyMs: 0 };
  }

  /**
   * Replaces the daemon's start token with a new one, before any other request uses it (startContainer is serialized
   * by `starting`). The start token travels in the container's start environment, which stays readable inside the
   * container (the runtime's OCI config under /run, the daemon's /proc/<pid>/environ); after this it opens nothing.
   * An image without the endpoint (404) keeps its start token, as before. Any other failure fails the start.
   */
  private async rotateControlToken(container: Container, startToken: string): Promise<string> {
    const next = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    const res = await container.getTcpPort(this.port).fetch("http://container/rotate_token", {
      method: "POST",
      headers: { "X-Camelfs-Daemon-Token": startToken, "Content-Type": "application/json" },
      body: JSON.stringify({ token: next }),
      signal: AbortSignal.timeout(5_000),
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) return startToken;
    if (!res.ok) throw new ApiError(502, "container_start_failed", `camelfs-cf-containerd refused the control token rotation (${res.status})`);
    await this.ctx.storage.put("daemon-control-token-v1", next);
    return next;
  }

  /** The image this deployment starts (the `camelfs` image), or undefined when the binding names none. */
  private imageRef(): string | undefined {
    const images = (this.ctx.container as unknown as { images?: Record<string, string> } | undefined)?.images;
    return images?.camelfs ?? (images ? Object.values(images)[0] : undefined);
  }

  private async waitForDaemon(container: Container, t0: number, controlToken: string, probe: EgressCaProbe | null): Promise<number> {
    const containerWithExtras = container as unknown as {
      monitor?: () => Promise<void>;
      exec?: (
        argv: string[],
        opts?: { signal?: AbortSignal; stdout?: string; stderr?: string },
      ) => Promise<{ exitCode: Promise<number> }>;
    };
    if (probe && !containerWithExtras.exec) throw new ApiError(502, probe.code, "The container cannot run the CA setup for limited networking");

    const watch = containerWithExtras.monitor?.().then(
      () => {
        throw new ApiError(502, "container_exited", "Cloudflare container exited during startup");
      },
      (err: unknown) => {
        throw new ApiError(
          502,
          "container_start_failed",
          `Cloudflare container failed to start: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    );
    watch?.catch(() => {});

    // When `probe === null` (unrestricted start, no CA install), skip `container.exec` and satisfy readiness
    // directly from authenticated `/healthz`: the platform's readiness exec can stall indefinitely while the daemon
    // is already serving (production 2026-12-04). When `probe !== null`, the CA install exec still runs alongside
    // `/healthz`.
    let execReadyMs = 0;
    let settled = false;
    const readyExec = probe
      ? (async () => {
        const proc = await containerWithExtras.exec!(probe.argv, {
          signal: AbortSignal.timeout(this.readyTimeoutMs),
          stdout: "ignore",
          stderr: "ignore",
        });
        const rc = await proc.exitCode;
        if (rc !== 0) {
          throw new ApiError(502, probe.code, `Installing the interception CA for limited networking exited with ${rc}`);
        }
        execReadyMs = Date.now() - t0;
      })()
      : Promise.resolve();
    readyExec.catch(() => {});

    const healthz = (async () => {
      const tcp = container.getTcpPort(this.port);
      const deadline = Date.now() + this.readyTimeoutMs;
      let lastErr = "";
      while (Date.now() < deadline && !settled) {
        try {
          const res = await tcp.fetch("http://container/healthz", {
            headers: { "X-Camelfs-Daemon-Token": controlToken },
            signal: AbortSignal.timeout(2_000),
          });
          if (res.ok && res.headers.get("X-Camelfs-Daemon-Protocol") === String(DAEMON_PROTOCOL)) {
            await res.body?.cancel().catch(() => {});
            return;
          }
          await res.body?.cancel().catch(() => {});
          if (res.ok) {
            // The daemon is up but speaks another protocol (an image older or newer than this Worker): waiting cannot
            // fix that, so the start fails now, naming both versions.
            throw new ApiError(
              502,
              "daemon_protocol_mismatch",
              `camelfs-cf-containerd answered protocol ${res.headers.get("X-Camelfs-Daemon-Protocol") ?? "none"}; this Worker needs ${DAEMON_PROTOCOL}`,
            );
          }
          lastErr = `HTTP ${res.status}`;
        } catch (err) {
          if (err instanceof ApiError && err.code === "daemon_protocol_mismatch") throw err;
          lastErr = err instanceof Error ? err.message : String(err);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new ApiError(
        504,
        "container_port_timeout",
        `camelfs-cf-containerd port 8080 not ready after execReady=${execReadyMs}ms: ${lastErr}`,
      );
    })();
    healthz.catch(() => {});

    let healthy = false;
    healthz.then(() => { healthy = true; }, () => {});
    try {
      const both = Promise.all([readyExec, healthz]);
      // The whole wait is bounded too: the platform's readiness exec has never returned (its abort signal ignored)
      // while /healthz answered, and Promise.all then waited forever, holding the boot, its bash command and the run
      // (production 2026-12-04: a prestart pending 10 minutes until its orphan alarm destroyed the container).
      await withTimeout(untilExited(both, watch), this.readyTimeoutMs + this.readyWaitSlackMs, "container readiness");
    } catch (err) {
      if (!(err instanceof DeadlineError)) throw err;
      throw new ApiError(
        504,
        "container_port_timeout",
        `camelfs-cf-containerd not ready within ${err.ms} ms: the platform's readiness exec ${probe ? (execReadyMs ? "returned" : "never returned") : "was skipped"}, /healthz ${healthy ? "answered" : "did not answer"}`,
      );
    } finally {
      settled = true;
    }
    return execReadyMs;
  }

  /**
   * Pushes the orphan watchdog to at least `minMs` from now. A daemon call used to rewrite the alarm twice, and the
   * platform holds a Durable Object's response until its writes are durable, so every exec and collect paid for them.
   * Now a call writes only when the armed time would move by more than CONTAINER_ORPHAN_REARM_SLACK_MS (an idle
   * container is still destroyed 9-10 minutes after its last call), or when a long call needs a later alarm.
   */
  private async armOrphanAlarm(minMs = CONTAINER_ORPHAN_IDLE_MS): Promise<void> {
    const now = Date.now();
    const at = now + Math.max(minMs, CONTAINER_ORPHAN_IDLE_MS);
    const slack = minMs > CONTAINER_ORPHAN_IDLE_MS ? 0 : CONTAINER_ORPHAN_REARM_SLACK_MS;
    if (this.orphanAlarmAt !== null && this.orphanAlarmAt >= at - slack) return;
    await this.ctx.storage.setAlarm(at);
    this.orphanAlarmAt = at;
  }

  /**
   * Nobody has addressed this container for CONTAINER_ORPHAN_IDLE_MS: its owner lost it (a failed
   * mount, a lost VM row, a swallowed destroy). Destroy it; a destroy that fails re-arms the alarm so
   * the instance is not billed until the platform evicts it.
   */
  async alarm(): Promise<void> {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "alarm");
    this.orphanAlarmAt = null;
    const role = await this.ctx.storage.get(ROLE_KEY);
    if (role === "environment" && (await this.environmentAlarm())) return;
    const container = this.ctx.container;
    if (!container?.running) return;
    if (this.partUpload) await this.dropPartUpload(this.partUpload.ticket, "the orphaned container is destroyed");
    console.warn(
      JSON.stringify({
        event: "camelfs_container_orphan_destroy",
        idleMs: CONTAINER_ORPHAN_IDLE_MS,
        vmId: this.ctx.id.name ?? null,
      }),
    );
    try {
      await this.boundedDestroy(container);
    } catch (err) {
      console.error("camelfs container: orphan destroy failed; retrying", err);
      await this.ctx.storage.setAlarm(Date.now() + CONTAINER_ORPHAN_DESTROY_RETRY_MS);
      this.orphanAlarmAt = Date.now() + CONTAINER_ORPHAN_DESTROY_RETRY_MS;
    }
  }

  // ---- Environments: one holder per (account, environment) builds and keeps its snapshot ----

  private envBuilding = false;
  /** Callers of `environmentAwait` waiting in this instance for the pending build to end (woken by `buildEnvironment`). */
  private envWaiters = new Set<() => void>();

  private assertHolder(tenantId: string, envKey: string): void {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "assertHolder");
    const ns = this.env.CAMELFS_CONTAINER_DO;
    if (!ns || !/^env-[0-9a-f]{32}$/.test(envKey) || !this.ctx.id.equals(ns.idFromName(environmentHolderName(tenantId, envKey)))) {
      throw new ApiError(400, "invalid_environment", "Environment identity does not match this holder");
    }
  }

  private envScope(): string {
    return `${this.imageRef() ?? "unnamed-image"}|daemon-${DAEMON_PROTOCOL}`;
  }

  private static envStatus(row: EnvHolderRow): SandboxEnvStatus & { snapshotId?: string } {
    return {
      envKey: row.envKey,
      state: row.state,
      updatedAt: row.updatedAt,
      ...(row.error ? { error: row.error } : {}),
      ...(row.state === "ready" && row.snapshot ? { snapshotBytes: row.snapshot.size, snapshotId: row.snapshot.id } : {}),
      ...(row.buildMs !== undefined ? { buildMs: row.buildMs } : {}),
      ...(row.buildPhases?.length ? { buildPhases: row.buildPhases } : {}),
      ...(row.systemPackages?.length ? { systemPackages: row.systemPackages } : {}),
    };
  }

  /**
   * Returns the environment's state and starts its build when there is none for this image yet (a new environment, a
   * deploy of another image or daemon protocol), when `retry` asks again after a failure, or when a pending build was
   * lost. Only the trusted Worker calls it, with the tenant it authenticated.
   */
  async environmentEnsure(input: {
    tenantId: string;
    envKey: string;
    spec: SandboxEnvironment;
    network: NetworkPolicy | null;
    retry?: boolean;
  }): Promise<SandboxEnvStatus & { snapshotId?: string }> {
    this.assertHolder(input.tenantId, input.envKey);
    if (this.env.CAMELFS_CONTAINER_URL || !this.ctx.container) {
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }
    await this.ctx.storage.put(ROLE_KEY, "environment");
    const scope = this.envScope();
    let row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    const now = Date.now();
    const stale = row?.state === "pending" && !this.envBuilding && now - (row.buildStartedAt ?? row.updatedAt) > ENV_BUILD_STALE_MS;
    const retry = row?.state === "failed" && input.retry && now - row.updatedAt >= ENV_RETRY_MIN_MS;
    if (stale && row?.scope === scope && row.systemBase) {
      // A build whose system stage is done lost its alarm: resume at the tenant stage.
      row = { ...row, buildStartedAt: now };
      await this.ctx.storage.put(ENV_HOLDER_KEY, row);
      await this.ctx.storage.setAlarm(now + 10);
      this.orphanAlarmAt = null;
      console.log(JSON.stringify({ event: "camelfs_env_build_resumed", envKey: input.envKey, scope }));
    } else if (!row || row.scope !== scope || retry || stale) {
      row = { tenantId: input.tenantId, envKey: input.envKey, spec: input.spec, network: input.network, scope, state: "pending", updatedAt: now };
      await this.ctx.storage.put(ENV_HOLDER_KEY, row);
      await this.ctx.storage.setAlarm(now + 10);
      this.orphanAlarmAt = null;
      console.log(JSON.stringify({ event: "camelfs_env_build_queued", envKey: input.envKey, scope }));
    }
    return CamelfsContainerDO.envStatus(row);
  }

  /**
   * `environmentEnsure`, then, while the build is pending, waits here until it ends (ready, failed or on to its next
   * stage) or `waitMs` (at most ENV_AWAIT_MAX_MS) passes, and answers the state then. A command waiting for its
   * environment boots its VM as soon as the snapshot is ready instead of on its next poll.
   */
  async environmentAwait(
    input: Parameters<CamelfsContainerDO["environmentEnsure"]>[0],
    waitMs: number,
  ): Promise<SandboxEnvStatus & { snapshotId?: string }> {
    const deadline = Date.now() + Math.min(Math.max(waitMs, 0), ENV_AWAIT_MAX_MS);
    for (;;) {
      const status = await this.environmentEnsure(input);
      const left = deadline - Date.now();
      if (status.state !== "pending" || left <= 0) return status;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.envWaiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.envWaiters.add(wake);
      });
    }
  }

  protected wakeEnvWaiters(): void {
    for (const wake of [...this.envWaiters]) wake();
  }

  async environmentStatus(tenantId: string, envKey: string): Promise<(SandboxEnvStatus & { snapshotId?: string }) | null> {
    this.assertHolder(tenantId, envKey);
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    return row && row.scope === this.envScope() ? CamelfsContainerDO.envStatus(row) : null;
  }

  /**
   * A VM could not start from this environment's snapshot (expired after 30 days without a restore, or gone): build it
   * again. The boot that failed reports its error; nothing boots the bare image instead.
   */
  async environmentRestoreFailed(tenantId: string, envKey: string, snapshotId: string, error: string): Promise<void> {
    this.assertHolder(tenantId, envKey);
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    if (!row || row.snapshot?.id !== snapshotId) return;
    console.warn(JSON.stringify({ event: "camelfs_env_restore_failed", envKey, error: error.slice(0, 300) }));
    // The system stage's snapshot is as old as the environment's: built again too.
    await this.ctx.storage.put(ENV_HOLDER_KEY, { ...row, state: "pending", snapshot: undefined, systemBase: undefined, updatedAt: Date.now() } satisfies EnvHolderRow);
    await this.ctx.storage.setAlarm(Date.now() + 10);
    this.orphanAlarmAt = null;
  }

  /** The holder's alarm: build a pending environment, else destroy a container the build left running. */
  private async environmentAlarm(): Promise<boolean> {
    const row = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
    if (!row || this.envBuilding) return this.envBuilding;
    if (row.state !== "pending") return false;
    this.envBuilding = true;
    const t0 = Date.now();
    let next = false;
    try {
      next = await this.buildEnvironment(row, t0 + ENV_BUILD_DEADLINE_MS);
      // The tenant stage runs in this same alarm when there is time for it (an alarm runs at most 15 minutes);
      // otherwise in the next one.
      const left = ENV_ALARM_BUDGET_MS - (Date.now() - t0);
      if (next && left >= ENV_TENANT_STAGE_MIN_MS) {
        const current = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
        next = false;
        if (current?.state === "pending" && current.systemBase) await this.buildEnvironment(current, t0 + ENV_ALARM_BUDGET_MS);
      }
    } finally {
      this.envBuilding = false;
    }
    if (next) {
      await this.ctx.storage.setAlarm(Date.now() + 10);
      this.orphanAlarmAt = null;
    }
    return true;
  }

  /**
   * Builds a pending environment, one stage per alarm. Without system packages: one container from the image, under
   * the agent's network. With them: first a container from the image whose egress reaches only the Debian mirror runs
   * apt (as root, before any tenant process), then, when the environment also has tenant steps, a second container
   * restored from that one's snapshot runs them under the agent's network (the daemon refuses to run apt there). An
   * environment of only system packages is one container under the mirror's egress. A failure at any stage fails the
   * environment; only a finished build is snapshotted for VMs.
   */
  private async buildEnvironment(row: EnvHolderRow, deadlineAt: number): Promise<boolean> {
    const t0 = Date.now();
    await this.ctx.storage.put(ENV_HOLDER_KEY, { ...row, buildStartedAt: t0 } satisfies EnvHolderRow);
    // This stage's timeline, recorded with the row when the stage ends (ready, failed, or on to the tenant stage).
    const phase: SandboxEnvBuildPhase = { stage: "single", queueMs: Math.max(0, t0 - (row.buildStartedAt ?? row.updatedAt)) };
    const finish = async (update: Partial<EnvHolderRow>) => {
      const current = await this.ctx.storage.get<EnvHolderRow>(ENV_HOLDER_KEY);
      // A newer build (another image) replaced this one meanwhile: keep its row.
      if (!current || current.scope !== row.scope || current.envKey !== row.envKey) return false;
      const ended = update.state !== undefined || update.systemBase !== undefined;
      await this.ctx.storage.put(ENV_HOLDER_KEY, {
        ...current,
        ...update,
        ...(ended ? { buildPhases: [...(row.buildPhases ?? []), { ...phase, totalMs: Date.now() - t0 }] } : {}),
        updatedAt: Date.now(),
        buildMs: (current.buildMs && update.state !== undefined && current.systemBase ? current.buildMs : 0) + Date.now() - t0,
      } satisfies EnvHolderRow);
      // Ready, failed, or on to the tenant stage: a waiting command looks again now.
      if (update.state !== undefined || update.systemBase !== undefined) this.wakeEnvWaiters();
      return true;
    };
    const fail = (code: string, message: string, logTail?: string) =>
      finish({ state: "failed", snapshot: undefined, systemBase: undefined, error: { code, message: message.slice(0, 2000), ...(logTail ? { logTail: logTail.slice(-8192) } : {}) } });
    const system = systemPackages(row.spec);
    const tenantSteps = installsPackages(row.spec) || (row.spec.setup?.length ?? 0) > 0;
    // "system": the apt stage of a two-stage build; "tenant": its second stage; "single": everything in one container.
    const stage: "system" | "tenant" | "single" = system.length && tenantSteps ? (row.systemBase ? "tenant" : "system") : "single";
    phase.stage = stage;
    const mirrorOnly = system.length > 0 && stage !== "tenant";
    // Set when the system stage is done: the tenant stage runs next (environmentAlarm).
    let nextStage = false;
    const pinned = system.length ? await this.ctx.storage.get<SystemPins>(ENV_SYSTEM_PINS_KEY) : undefined;
    const pins = pinned && pinned.packages.join(" ") === system.join(" ") ? pinned : undefined;
    const maxAttempts = mirrorOnly ? Math.max(1, this.envTransientMaxAttempts) : 1;
    let totalAptRetries = 0;
    for (let attempt = 1; ; attempt++) {
      let retryDelayMs: number | null = null;
      try {
        // The apt stage reaches only the Debian mirror; every other stage runs under the agent's own network policy
        // (with the package-manager hosts when it installs packages).
        // A rebuild that pins versions may need the snapshot archive for those the CDN no longer has.
        const mirror = pins ? [...DEBIAN_MIRROR_HOSTS, DEBIAN_SNAPSHOT_HOST] : [...DEBIAN_MIRROR_HOSTS];
        await this.putEgress(mirrorOnly ? { allowedHosts: mirror } : row.network ? sandboxEgress(row.network) : null);
        if (stage === "tenant") await this.ctx.storage.put(ENV_BUILD_BASE_KEY, { id: row.systemBase!.id });
        else await this.ctx.storage.delete(ENV_BUILD_BASE_KEY);
        const install = await this.proxy("/env/install", "POST", JSON.stringify({
          envKey: row.envKey,
          packages: stage === "system" ? {} : (({ system: _s, ...rest }) => rest)(row.spec.packages ?? {}),
          setup: stage === "system" ? [] : row.spec.setup ?? [],
          files: stage === "system" ? [] : row.spec.files ?? [],
          env: row.spec.env ?? {},
          ...(stage !== "system" && row.spec.layout ? { layout: row.spec.layout } : {}),
          shellEnv: row.network && !mirrorOnly ? LIMITED_EGRESS_SHELL_ENV : {},
          timeoutS: ENV_INSTALL_TIMEOUT_S,
          ...(system.length ? { system: { packages: system, ...(pins ? { pins: pins.pins, pinnedAt: pins.at } : {}) } } : {}),
          ...(stage === "system" ? { stage: "system" } : {}),
          ...(stage === "tenant" ? { systemInstalled: true } : {}),
        }), 60_000);
        // The build container's cold start is part of that call.
        phase.containerStartMs = install.coldStarted ? install.bootMs : 0;
        const installStartedAt = Date.now();
        if (install.status !== 202) {
          await fail("environment_build_failed", `The sandbox refused the environment build (HTTP ${install.status}): ${install.text.slice(0, 500)}`);
          return false;
        }
        let status: {
          state: string; error?: string; code?: string; logTail?: string; exitCode?: number; step?: string; stage?: string; systemInstalled?: string[];
          durationMs?: number; aptRetries?: number;
        } = { state: "running" };
        while (status.state === "running") {
          if (Date.now() > deadlineAt) {
            await fail("environment_build_timeout", `The environment build did not finish within ${Math.round((deadlineAt - t0) / 60_000)} minutes (at: ${status.step ?? "start"})`, status.logTail);
            return false;
          }
          await sleep(this.envStatusPollMs);
          const res = await this.proxy("/env/status", "GET", undefined, 30_000);
          if (res.status !== 200) throw new Error(`/env/status answered ${res.status}`);
          status = JSON.parse(res.text) as typeof status;
        }
        // The daemon's own install time, and how much later this loop saw it end.
        const installWallMs = Date.now() - installStartedAt;
        phase.installMs = status.durationMs ?? installWallMs;
        phase.statusWaitMs = Math.max(0, installWallMs - phase.installMs);
        totalAptRetries += status.aptRetries ?? 0;
        if (totalAptRetries) phase.aptRetries = totalAptRetries;
        if (status.state !== "ready") {
          const delayMs = envBuildRetryDelayMs(attempt, this.envTransientRetryBaseMs);
          if (
            mirrorOnly &&
            attempt < maxAttempts &&
            isTransientEnvBuildError(status.code, status.error, status.logTail) &&
            Date.now() + delayMs + 5_000 < deadlineAt
          ) {
            totalAptRetries += 1;
            phase.aptRetries = totalAptRetries;
            retryDelayMs = delayMs;
            console.warn(JSON.stringify({
              event: "camelfs_env_build_transient_retry",
              envKey: row.envKey,
              stage,
              attempt,
              maxAttempts,
              delayMs,
              code: status.code ?? "environment_build_failed",
              error: (status.error ?? "").slice(0, 300),
            }));
          } else {
            await fail(status.code || "environment_build_failed", status.error ?? `The environment build ended ${status.state}`, status.logTail);
            return false;
          }
        } else if (stage === "system" && status.stage !== "system") {
          await fail("environment_build_failed", "The sandbox did not stop after the system packages (daemon too old?)", status.logTail);
          return false;
        } else {
          // The first build's exact versions are recorded with the environment; rebuilds pin them.
          const installed = status.systemInstalled ?? [];
          if (stage !== "tenant" && system.length) {
            if (!pins && installed.length) {
              await this.ctx.storage.put(ENV_SYSTEM_PINS_KEY, { packages: system, pins: installed, at: debianTimestamp(t0) } satisfies SystemPins);
            }
            await finish({ systemPackages: installed });
          }
          const snapshotter = this.ctx.container as unknown as { snapshotContainer?: (o?: { name?: string }) => Promise<{ id: string; size: number }> };
          if (!snapshotter?.snapshotContainer) {
            await fail("environment_snapshot_unavailable", "This runtime cannot snapshot containers (snapshotContainer)");
            return false;
          }
          const snapshotStartedAt = Date.now();
          if (stage === "system") {
            const base = await snapshotter.snapshotContainer({ name: `${row.envKey}-system` });
            phase.snapshotMs = Date.now() - snapshotStartedAt;
            // Still pending: the next alarm runs the tenant stage from this snapshot.
            nextStage = await finish({ systemBase: { id: base.id, size: base.size }, buildStartedAt: Date.now() });
            return nextStage;
          }
          const snap = await snapshotter.snapshotContainer({ name: row.envKey });
          phase.snapshotMs = Date.now() - snapshotStartedAt;
          await finish({ state: "ready", snapshot: { id: snap.id, size: snap.size }, error: undefined });
          console.log(JSON.stringify({ event: "camelfs_env_build_ready", envKey: row.envKey, buildMs: Date.now() - t0, snapshotBytes: snap.size, stage, phase }));
          return nextStage;
        }
      } catch (err) {
        await fail("environment_build_error", err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        await this.destroyContainer().catch((err) => console.error("camelfs env build: destroy failed", err));
        await this.ctx.storage.delete(NETWORK_KEY);
        await this.ctx.storage.delete(BLOCKED_KEY);
        await this.ctx.storage.delete(ENV_BUILD_BASE_KEY);
      }
      if (retryDelayMs === null) return nextStage;
      if (retryDelayMs > 0) await sleep(retryDelayMs);
    }
  }

  async proxy(
    path: string,
    method: string,
    body?: string,
    timeoutMs?: number,
  ): Promise<{
    status: number;
    text: string;
    coldStarted: boolean;
    bootMs: number;
    execReadyMs: number;
  }> {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "proxy");
    const bound = Math.min(Math.max(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, 1_000), PROXY_MAX_TIMEOUT_MS);
    // Alarms interleave with an awaited call, so the watchdog must outlast this call's own bound.
    await this.armOrphanAlarm(bound + 60_000);
    const { container, controlToken, coldStarted, bootMs, execReadyMs } = await this.ensureStarted();
    const tcp = container.getTcpPort(this.port);
    const res = await tcp.fetch(`http://container${path}`, {
      method,
      headers: {
        "X-Camelfs-Daemon-Token": controlToken,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body,
      signal: AbortSignal.timeout(bound),
    });
    const text = await readDaemonResponseText(res);
    await this.armOrphanAlarm();
    return { status: res.status, text, coldStarted, bootMs, execReadyMs };
  }

  /** proxy() for an answer that may be binary (the binary delta framing): its bytes and content type, not text. */
  async proxyBytes(
    path: string,
    method: string,
    body?: string,
    timeoutMs?: number,
  ): Promise<{ status: number; contentType: string; bytes: Uint8Array }> {
    if (containerBindingPending(this.env)) refuseBindingPending(this.ctx, "container", this.bindingPending, "proxyBytes");
    const bound = Math.min(Math.max(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, 1_000), PROXY_MAX_TIMEOUT_MS);
    await this.armOrphanAlarm(bound + 60_000);
    const { container, controlToken } = await this.ensureStarted();
    const tcp = container.getTcpPort(this.port);
    const res = await tcp.fetch(`http://container${path}`, {
      method,
      headers: {
        "X-Camelfs-Daemon-Token": controlToken,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body,
      signal: AbortSignal.timeout(bound),
    });
    const bytes = await readDaemonResponseBytes(res);
    await this.armOrphanAlarm();
    return { status: res.status, contentType: res.headers.get("Content-Type") ?? "", bytes };
  }

  /** Owner-driven stop. The orphan alarm stays armed until the destroy succeeded. */
  /** `container.destroy()`, failing with `504 container_destroy_timeout` when the platform has not answered in time. */
  private async boundedDestroy(container: Container): Promise<void> {
    try {
      await withTimeout(() => container.destroy(), this.destroyDeadlineMs, "container destroy");
    } catch (err) {
      if (!(err instanceof DeadlineError)) throw err;
      console.warn(JSON.stringify({ event: "camelfs_container_destroy_timeout", vmId: this.ctx.id.name ?? null, deadlineMs: err.ms }));
      throw new ApiError(504, "container_destroy_timeout", `The container did not stop within ${err.ms} ms; it is destroyed later`);
    }
  }

  async destroyContainer(): Promise<void> {
    if (this.partUpload) await this.dropPartUpload(this.partUpload.ticket, "the container is destroyed");
    if (this.ctx.container?.running) {
      try {
        await this.boundedDestroy(this.ctx.container);
      } catch (err) {
        // Still running, or still stopping: the orphan alarm destroys it later rather than leave it billed.
        const at = Date.now() + CONTAINER_ORPHAN_DESTROY_RETRY_MS;
        await this.ctx.storage.setAlarm(at).then(() => { this.orphanAlarmAt = at; }, () => {});
        throw err;
      }
    }
    this.blobInterceptorRegistered = false;
    this.orphanAlarmAt = null;
    // The alarm on a stopped container is a no-op, so a failed delete here is harmless.
    await this.ctx.storage.deleteAlarm().catch(() => {});
  }
}

/** Time bound for one daemon call: an exec runs for its own timeout plus marshalling grace. */
export function daemonCallTimeoutMs(path: string, payload: unknown): number | undefined {
  if (path === "/delta_blob_upload") {
    // The daemon's own bound on one upload (30 s plus 1 s per MiB, delta_blobs.go), twice: a part upload that fails
    // late is followed by a whole one in the same call (as uploadTicketTtlMs allows).
    const size = (payload as { size?: number } | undefined)?.size;
    return typeof size === "number" && size > 0 ? 2 * (30_000 + Math.ceil(size / (1 << 20)) * 1_000) + 10_000 : undefined;
  }
  if (path === "/apply_blob_ops") {
    // The daemon fetches the named blobs within 30 s plus 1 s per MiB of them (main.go applyOps).
    const ops = (payload as { ops?: Array<{ size?: number }> } | undefined)?.ops ?? [];
    const bytes = ops.reduce((n, op) => n + (typeof op.size === "number" && op.size > 0 ? op.size : 0), 0);
    return 30_000 + Math.ceil(bytes / (1 << 20)) * 1_000 + 10_000;
  }
  if (!path.startsWith("/exec")) return undefined;
  const timeoutS = (payload as { timeoutS?: number } | undefined)?.timeoutS;
  if (typeof timeoutS !== "number" || !(timeoutS > 0)) return undefined;
  return timeoutS * 1000 + EXEC_CALL_GRACE_MS;
}

export async function callContainerDaemon<T>(
  env: Env,
  vmId: string,
  path: string,
  method: "GET" | "POST" = "POST",
  payload?: unknown,
  /** `/mount` only: the VM's network policy, fixed for its life (bound earlier by `prestartContainer`). */
  mount?: { network?: NetworkPolicy | null },
): Promise<T> {
  const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
  const timeoutMs = daemonCallTimeoutMs(path, payload);
  let status: number;
  let text: string;

  const containerStub = env.CAMELFS_CONTAINER_DO?.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
  // Lineage code on a version without its bindings (transfer-window.ts): retryable, not a 501 or 503 misconfiguration.
  if (!containerStub && lineageBindingPending(env)) throw bindingPendingError("lineage");
  if (mount?.network && (env.CAMELFS_CONTAINER_URL || !containerStub)) {
    // A local daemon override or a missing container binding has no egress control: refuse, never run unrestricted.
    throw new ApiError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }

  if (env.CAMELFS_CONTAINER_URL) {
    if (!env.CAMELFS_CONTAINER_TOKEN) {
      throw new ApiError(503, "container_auth_missing", "CAMELFS_CONTAINER_TOKEN is required for the local daemon override");
    }
    const base = env.CAMELFS_CONTAINER_URL.replace(/\/+$/, "");
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(bodyStr !== undefined ? { "Content-Type": "application/json" } : {}),
        // The local router starts one daemon per container, as production runs one container per DO.
        "X-Camel-Vm-Id": vmId,
        "X-Camelfs-Daemon-Token": env.CAMELFS_CONTAINER_TOKEN,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(Math.min(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, PROXY_MAX_TIMEOUT_MS)),
    });
    status = res.status;
    text = await readDaemonResponseText(res);
  } else if (containerStub) {
    const res = await containerStub.proxy(path, method, bodyStr, timeoutMs);
    status = res.status;
    text = res.text;
  } else {
    throw new ApiError(
      503,
      "compute_not_configured",
      "Neither CAMELFS_CONTAINER_URL nor CAMELFS_CONTAINER_DO binding is configured",
    );
  }

  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (status < 200 || status >= 300) {
    const errObj =
      parsed && typeof parsed === "object" && "error" in parsed
        ? (parsed as { error?: { code?: string; message?: string } }).error
        : undefined;
    throw new ApiError(
      status,
      errObj?.code ?? `container_${status}`,
      errObj?.message ?? (text || `camelfs-cf-containerd HTTP ${status}`),
    );
  }

  return parsed as T;
}

/**
 * A cold boot's container start, begun before the boot's other work (`CamelfsContainerDO.prestart`): binds the container
 * to the VM under its network policy, confirms the egress it echoes (lib/sandbox-policy.ts), and starts it.
 * Without a container binding (an external daemon) it does nothing; a limited VM there is refused, as `/mount` refuses it.
 */
export async function prestartContainer(
  env: Env,
  vmId: string,
  network: NetworkPolicy | null,
  environment?: VmEnvironment | null,
  /** The instance type the VM runs at, always named (the lineage resolves the default): the container is bound to it. */
  size?: VmSize | null,
  secrets?: EgressSecretsProps | null,
  prestartDeadlineMs = CONTAINER_PRESTART_DEADLINE_MS,
): Promise<{ coldStarted: boolean; bootMs: number; execReadyMs: number; hopMs: number; initMs: number } | null> {
  const ns = env.CAMELFS_CONTAINER_DO;
  // Lineage code on a version without its bindings (transfer-window.ts): retryable, not a 501 or a boot without a
  // container.
  if (!ns && lineageBindingPending(env)) throw bindingPendingError("lineage");
  if (network && (env.CAMELFS_CONTAINER_URL || !ns)) {
    throw new ApiError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (secrets?.bindings.length && (env.CAMELFS_CONTAINER_URL || !ns)) {
    throw new ApiError(501, "egress_secrets_unsupported", "This camelfs deployment has no egress gateway for vault environment variables");
  }
  if (environment && (env.CAMELFS_CONTAINER_URL || !ns)) {
    throw new ApiError(501, "environment_unsupported", "This camelfs deployment cannot boot a VM from an environment's snapshot");
  }
  if (size && size !== deploymentVmSize(env) && (!ns || !vmSizesSupported(env))) {
    throw new ApiError(501, "instance_type_unsupported", "This camelfs deployment cannot start a VM at a chosen instance type (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on)");
  }
  if (!ns) return null;
  const calledAt = Date.now();
  // A container DO is new per VM (its id is the VM's), so it runs this code: it binds and echoes the named size and
  // vault variables.
  const egress = secrets?.bindings.length ? secrets : null;
  const stub = ns.get(ns.idFromName(vmId));
  let started: Awaited<ReturnType<CamelfsContainerDO["prestart"]>>;
  try {
    // Every step inside is bounded; this bounds a platform call that never returns, so a boot cannot hang its command.
    // A closure, not the RPC promise: an RPC promise is callable, and withTimeout would call it with an AbortSignal.
    started = await withTimeout(
      () => size || egress
        ? stub.prestart(vmId, network, environment ?? null, size ?? null, egress)
        : stub.prestart(vmId, network, environment ?? null),
      prestartDeadlineMs,
      "container prestart",
    ) as Awaited<ReturnType<CamelfsContainerDO["prestart"]>>;
  } catch (err) {
    if (!(err instanceof DeadlineError)) throw err;
    throw new ApiError(504, "container_start_timeout", `The workspace container did not start within ${err.ms} ms`);
  }
  // A container DO from before environments (or sizes, or vault variables) ignores the field and echoes none: refused,
  // never the bare image, another size, or a VM without its gateway.
  assertSandboxPolicyConfirmed("the workspace container", {
    networkKey: vmEgressKey(network, egress?.bindings),
    accessKey: "",
    ...(environment ? { envKey: environment.envKey } : {}),
    ...(size ? { sizeKey: vmSizeKey(size) } : {}),
  }, {
    networkKey: (started as { egressKey?: string } | undefined)?.egressKey,
    accessKey: "",
    envKey: (started as { envKey?: string } | undefined)?.envKey,
    sizeKey: (started as { sizeKey?: string } | undefined)?.sizeKey,
  });
  return {
    coldStarted: started.coldStarted,
    bootMs: started.bootMs,
    execReadyMs: started.execReadyMs,
    // The hop into the container DO (creating it, on a cold boot), by two clocks: indicative, not exact.
    hopMs: Math.max(0, started.enteredAt - calledAt),
    initMs: started.initMs,
  };
}

/** A daemon response is read up to EXEC_OUTPUT_LIMITS.daemonResponseBytes; past that it is an error, not a buffer. */
async function readDaemonResponseBytes(res: Response): Promise<Uint8Array> {
  try {
    return await readBodyCapped(res, EXEC_OUTPUT_LIMITS.daemonResponseBytes, { label: "camelfs-cf-containerd" });
  } catch (err) {
    if (err instanceof FetchError && err.kind === "too_large") {
      throw new ApiError(502, "container_response_too_large", `camelfs-cf-containerd response exceeded ${EXEC_OUTPUT_LIMITS.daemonResponseBytes} bytes`);
    }
    throw err;
  }
}

/** The binary delta framing's content type (camelfs-cf-containerd writeBinaryDelta). */
export const BINARY_DELTA_CONTENT_TYPE = "application/vnd.camelfs.delta-v1";

/**
 * callContainerDaemon for an answer that may be binary: its bytes and content type. Errors are those of
 * callContainerDaemon. A container DO from before proxyBytes (a deferred code update) has no such method: the caller
 * sees that error and goes back to callContainerDaemon.
 */
export async function callContainerDaemonBytes(
  env: Env,
  vmId: string,
  path: string,
  payload: unknown,
): Promise<{ contentType: string; bytes: Uint8Array }> {
  const bodyStr = JSON.stringify(payload);
  const timeoutMs = daemonCallTimeoutMs(path, payload);
  let status: number;
  let contentType: string;
  let bytes: Uint8Array;
  const containerStub = env.CAMELFS_CONTAINER_DO?.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
  if (!containerStub && lineageBindingPending(env)) throw bindingPendingError("lineage");
  if (env.CAMELFS_CONTAINER_URL) {
    if (!env.CAMELFS_CONTAINER_TOKEN) {
      throw new ApiError(503, "container_auth_missing", "CAMELFS_CONTAINER_TOKEN is required for the local daemon override");
    }
    // Every status counts as an answer here: the daemon's error body is read below like any other.
    const res = await fetchChecked(`${env.CAMELFS_CONTAINER_URL.replace(/\/+$/, "")}${path}`, {
      label: "camelfs-cf-containerd",
      timeoutMs: Math.min(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, PROXY_MAX_TIMEOUT_MS),
      maxBytes: EXEC_OUTPUT_LIMITS.daemonResponseBytes,
      okStatuses: () => true,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Camel-Vm-Id": vmId,
          "X-Camelfs-Daemon-Token": env.CAMELFS_CONTAINER_TOKEN,
        },
        body: bodyStr,
      },
    }).catch((err: unknown) => {
      if (err instanceof FetchError && err.kind === "too_large") {
        throw new ApiError(502, "container_response_too_large", `camelfs-cf-containerd response exceeded ${EXEC_OUTPUT_LIMITS.daemonResponseBytes} bytes`);
      }
      throw err;
    });
    status = res.status;
    contentType = res.headers.get("Content-Type") ?? "";
    bytes = res.bytes;
  } else if (containerStub) {
    ({ status, contentType, bytes } = await containerStub.proxyBytes(path, "POST", bodyStr, timeoutMs));
  } else {
    throw new ApiError(503, "compute_not_configured", "Neither CAMELFS_CONTAINER_URL nor CAMELFS_CONTAINER_DO binding is configured");
  }
  if (status < 200 || status >= 300) {
    const text = new TextDecoder().decode(bytes);
    let errObj: { code?: string; message?: string } | undefined;
    try {
      errObj = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error;
    } catch {
      errObj = undefined;
    }
    throw new ApiError(status, errObj?.code ?? `container_${status}`, errObj?.message ?? (text || `camelfs-cf-containerd HTTP ${status}`));
  }
  return { contentType, bytes };
}

async function readDaemonResponseText(res: Response): Promise<string> {
  try {
    return await readResponseTextBounded(res, EXEC_OUTPUT_LIMITS.daemonResponseBytes);
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new ApiError(
        502,
        "container_response_too_large",
        `camelfs-cf-containerd response exceeded ${err.maxBytes} bytes`,
      );
    }
    throw err;
  }
}

/**
 * Destroys a VM's container, bounded: the container DO bounds the platform's destroy itself, and this bounds the call
 * into it too (a container DO from before that bound, or a call that never returns). Past the deadline it fails with
 * `504 container_destroy_timeout`; the container's orphan alarm destroys it later.
 */
export async function destroyContainerInstance(env: Env, vmId: string, deadlineMs = CONTAINER_DESTROY_DEADLINE_MS + 5_000): Promise<void> {
  if (!env.CAMELFS_CONTAINER_DO && lineageBindingPending(env)) throw bindingPendingError("lineage");
  if (env.CAMELFS_CONTAINER_DO && !env.CAMELFS_CONTAINER_URL) {
    const stub = env.CAMELFS_CONTAINER_DO.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
    try {
      // A closure, not the RPC promise: an RPC promise is callable, and withTimeout would call it with an AbortSignal.
      await withTimeout(() => (stub as unknown as CamelfsContainerDO).destroyContainer(), deadlineMs, "destroy container");
    } catch (err) {
      if (!(err instanceof DeadlineError)) throw err;
      throw new ApiError(504, "container_destroy_timeout", `The container of ${vmId} did not stop within ${deadlineMs} ms; it is destroyed later`);
    }
  }
}

/** `work`, or the container's exit if that comes first (`exited` rejects when the container stops). */
function untilExited<T>(work: Promise<T>, exited: Promise<never> | undefined): Promise<T> {
  return exited ? Promise.race([work, exited]) : work;
}
