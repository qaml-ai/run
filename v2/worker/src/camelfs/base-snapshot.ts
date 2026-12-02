/**
 * The camelFS base snapshot (`CAMELFS_BASE=snapshot`; v2/docs/COLD_BOOT.md#base-snapshot).
 *
 * A workspace container boots from a container snapshot of Cloudflare's stock `cloudflare/debian-trixie` image (already
 * on every host) with our daemon and tools installed, instead of from our own 709 MB image that a host must pull first.
 *
 * - The artifacts: the daemon binary and the pinned tools tarball (`v2/camelfsd/base/camelfs_base.py`), published by the
 *   deploy to CAMELFS_BASE_BUCKET (written only by the deploy) under their sha256. Their digests are compiled in
 *   (`base-manifest.ts`) and checked in the Worker (`CamelfsBaseArtifactGateway`, `verifyBaseArtifacts`) and again in
 *   the build container before anything runs.
 * - The key: (stock image, daemon digest, tarball digest, daemon protocol). One base per key, global to the deployment:
 *   a snapshot handle restores from any Durable Object, it holds nothing of a tenant, and every boot's restore keeps its
 *   30-day TTL fresh. One registry Durable Object (`BASE_REGISTRY_NAME`) holds the handle; boots read it through an
 *   isolate cache.
 * - Builds run as the `CamelfsBaseWorkflow` (snapshot-workflows.ts) with instance id `<key>-g<generation>`, so boots,
 *   the canary and the post-deploy tick asking at once all join one build.
 * - The canary (`runBaseSnapshotTick`, the scheduled handler): every tick makes sure the current key has a base (a deploy
 *   that changed the key builds it at the first tick), and once an hour, or when the last restore is a week old,
 *   test-restores the snapshot in a throwaway container. A failed restore (Cloudflare updated the stock image, or the
 *   snapshot expired) starts a rebuild before a boot meets it, then rebuilds the environments built on the base.
 * - A boot that meets no ready base waits for the build (`resolveBaseSnapshot`), then fails with
 *   `503 sandbox_base_rebuilding`. Nothing ever boots another image instead; `CAMELFS_BASE=image` is the explicit,
 *   logged way back to the image.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { ApiError, type Env } from "../types.ts";
import { CAMELFS_BASE_MANIFEST } from "./base-manifest.ts";
import { durableTaskId } from "../lib/durable-task.ts";

/**
 * 4: read-only workspaces; 5: environments (/env/install, `envKey` in the mount); 6: Claude Managed Agents' session
 * directory (sessionDir: /mnt/session) and `/workspace` as the workspace root. The Worker replaces a container on another daemon.
 */
export const DAEMON_PROTOCOL = 6;
export const DAEMON_PATH = "/usr/local/bin/camelfs-cf-containerd";
/** What a restored snapshot runs: the same command as the image's ENTRYPOINT (`camelfsd/Dockerfile.cf-container`). */
export const DAEMON_ENTRYPOINT = [DAEMON_PATH, "--listen", ":8080", "--data-dir", "/tmp/camelfs", "--container-process-scope"];
export const STOCK_IMAGE = CAMELFS_BASE_MANIFEST.stockImage;
/** The build container's only reachable host: the Worker's artifact gateway. */
export const BASE_ARTIFACT_HOST = "camelfs-base.internal";
/** The single registry of base snapshots (a CamelfsContainerDO in the "base-registry" role). */
export const BASE_REGISTRY_NAME = "camelfs-base-registry";

export type CamelfsBaseMode = "image" | "snapshot";

/** `CAMELFS_BASE`: unset or `image` boots our image; `snapshot` the base snapshot. Anything else is a config error, not a default. */
export function camelfsBaseMode(env: Pick<Env, "CAMELFS_BASE">): CamelfsBaseMode {
  const value = (env.CAMELFS_BASE ?? "").trim();
  if (value === "" || value === "image") return "image";
  if (value === "snapshot") return "snapshot";
  throw new ApiError(500, "camelfs_base_invalid", `CAMELFS_BASE must be "image" or "snapshot", not "${value.slice(0, 40)}"`);
}

/** Whether VMs and environments boot from the base snapshot here: snapshot mode on the Cloudflare container backend. */
export function usesBaseSnapshot(env: Env): boolean {
  return camelfsBaseMode(env) === "snapshot" && Boolean(env.CAMELFS_CONTAINER_DO) && !env.CAMELFS_CONTAINER_URL;
}

/** The digests an artifact is checked against: the compiled manifest (tests pass small ones). */
export interface BaseArtifactDigests { daemon: { sha256: string; size: number }; tools: { sha256: string; size: number } }

export function baseArtifactKey(kind: "daemon" | "tools", manifest: BaseArtifactDigests = CAMELFS_BASE_MANIFEST): string {
  return kind === "daemon" ? `daemon/${manifest.daemon.sha256}` : `tools/${manifest.tools.sha256}.tar`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

let baseKeyMemo: Promise<string> | undefined;
/** `base-<32 hex>` of (stock image, daemon digest, tarball digest, protocol): another one is another base. */
export function baseKey(): Promise<string> {
  baseKeyMemo ??= sha256Hex(JSON.stringify([
    "camelfs-base-v1",
    STOCK_IMAGE,
    CAMELFS_BASE_MANIFEST.daemon.sha256,
    CAMELFS_BASE_MANIFEST.tools.sha256,
    DAEMON_PROTOCOL,
  ])).then((h) => `base-${h.slice(0, 32)}`);
  return baseKeyMemo;
}

/** The base Workflow instance of a key's build generation: everyone asking for that build joins it. */
export function baseWorkflowId(key: string, generation: number): Promise<string> {
  return durableTaskId(key, `g${generation}`);
}

/** An environment's Workflow instance: the tenant's environment on this base, per build generation. */
export async function environmentWorkflowId(tenantId: string, envKey: string, key: string, generation: number): Promise<string> {
  return durableTaskId("env", (await sha256Hex(JSON.stringify([tenantId, envKey, key]))).slice(0, 40), `g${generation}`);
}

/** The holder of (tenant, environment): a CamelfsContainerDO that builds and keeps the environment's snapshot. */
export function environmentHolderName(tenantId: string, envKey: string): string {
  return `env:${tenantId}:${envKey}`;
}

/** The snapshot a VM boots from when it has no environment. */
export interface BaseRef { key: string; snapshotId: string }

// ---- The artifacts ----

const ARTIFACT_HEADERS = { "Content-Type": "application/octet-stream", "Cache-Control": "private, no-store" };

/**
 * Streams `kind` from the bucket while hashing it; a body whose size or sha256 is not the compiled one errors at its
 * end (the reader gets a broken stream, not bytes it could take for good ones). The build container checks the file
 * again with its own sha256sum before using it.
 */
export async function verifiedArtifactStream(
  bucket: R2Bucket | undefined,
  kind: "daemon" | "tools",
  manifest: BaseArtifactDigests = CAMELFS_BASE_MANIFEST,
): Promise<Response> {
  if (!bucket) return new Response("CAMELFS_BASE_BUCKET is not bound\n", { status: 503 });
  const want = manifest[kind];
  const name = baseArtifactKey(kind, manifest);
  const obj = await bucket.get(name);
  if (!obj) return new Response(`${name} is not published (the deploy uploads it)\n`, { status: 404 });
  if (obj.size !== want.size) {
    await obj.body.cancel().catch(() => {});
    return new Response(`${name} is ${obj.size} bytes, not ${want.size}\n`, { status: 409 });
  }
  const digest = new crypto.DigestStream("SHA-256");
  const hashWriter = digest.getWriter();
  const checked = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      await hashWriter.write(chunk);
      controller.enqueue(chunk);
    },
    async flush(controller) {
      await hashWriter.close();
      const hex = Array.from(new Uint8Array(await digest.digest), (b) => b.toString(16).padStart(2, "0")).join("");
      if (hex !== want.sha256) controller.error(new Error(`${name} sha256 is ${hex}, not ${want.sha256}`));
    },
  });
  return new Response(obj.body.pipeThrough(checked), { headers: { ...ARTIFACT_HEADERS, "Content-Length": String(want.size) } });
}

/** The base Workflow's first step: both artifacts are published, with the compiled sizes and digests. */
export async function verifyBaseArtifacts(
  bucket: R2Bucket | undefined,
  manifest: BaseArtifactDigests = CAMELFS_BASE_MANIFEST,
): Promise<{ daemon: number; tools: number }> {
  const sizes = { daemon: 0, tools: 0 };
  for (const kind of ["daemon", "tools"] as const) {
    const res = await verifiedArtifactStream(bucket, kind, manifest);
    if (!res.ok) throw new Error(`base artifact ${kind}: ${(await res.text()).trim()}`);
    const reader = res.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sizes[kind] += value.byteLength;
    }
  }
  return sizes;
}

/** Serves the artifacts to a base build container only (it is the one container this host is intercepted for). */
export class CamelfsBaseArtifactGateway extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const kind = url.pathname === "/daemon" ? "daemon" : url.pathname === "/tools" ? "tools" : null;
    if (request.method !== "GET" || url.hostname !== BASE_ARTIFACT_HOST || url.search || !kind) {
      return new Response(null, { status: 404 });
    }
    return verifiedArtifactStream(this.env.CAMELFS_BASE_BUCKET, kind);
  }
}

// ---- The build ----

const STAGE = "/opt/camelrun-base-stage";
const VERSIONS_CMD = "node --version; python3 --version; git --version; gh --version | head -1; rg --version | head -1; " +
  "gcc --version | head -1; jq --version; curl --version | head -1; cat /etc/debian_version";

/** What the stock image is, recorded with each build (Cloudflare updates it without notice). Read-only. */
export const STOCK_FINGERPRINT_ARGV = ["sh", "-c", "cat /etc/debian_version; node --version; dpkg-query -W -f '${Version}' libc6"];

/** Tool versions a base reports (the build records them, the docs compare them with the image's). */
export const BASE_VERSIONS_ARGV = ["bash", "-lc", VERSIONS_CMD];

/** A Node.js one-liner (the stock image has Node and no curl) that fetches `url` to `out` and checks size and sha256. */
function fetchVerified(path: string, out: string, sha256: string, size: number): string {
  const js = `const c=require("crypto"),f=require("fs");` +
    `fetch("http://${BASE_ARTIFACT_HOST}${path}").then(async r=>{if(!r.ok)throw new Error("${path} HTTP "+r.status+": "+(await r.text()).slice(0,300));` +
    `const h=c.createHash("sha256"),w=f.createWriteStream("${out}",{mode:0o600});let n=0;` +
    `for await(const b of r.body){h.update(b);n+=b.length;if(!w.write(b))await new Promise(x=>w.once("drain",x))}` +
    `await new Promise((x,y)=>w.end(e=>e?y(e):x()));const d=h.digest("hex");` +
    `if(n!==${size}||d!=="${sha256}")throw new Error("${path}: "+n+" bytes, sha256 "+d)}).catch(e=>{console.error(String(e));process.exit(1)})`;
  return `node -e '${js}'`;
}

/**
 * The build, run as root in a fresh stock container whose only reachable host is the artifact gateway (internet off):
 * fetch both artifacts and check them (in Node while streaming, then with sha256sum), install the tool packages from
 * the tarball's local repository only (apt never reaches the internet), put our Node.js over the stock one, install
 * the daemon, and check what the image's hardening relies on (uid 1000 `node`, no /etc/ld.so.preload, the daemon's
 * own digest). This is the only time anything of the stock image runs as root; no tenant code exists yet, and the
 * container is destroyed after its snapshot. At serve time only the daemon runs as root, as with the image.
 */
export function baseBuildScript(key: string, opts: { variant?: BaseVariant } = {}): string {
  const m = CAMELFS_BASE_MANIFEST;
  // Test hook only (pilot): "stock-node" keeps the stock image's Node.js, for a smaller snapshot.
  const ourNode = opts.variant !== "stock-node";
  const apt = `-o Dir::Etc::SourceList=${STAGE}/local.list -o Dir::Etc::SourceParts=${STAGE}/none -o Dir::State::Lists=${STAGE}/lists ` +
    `-o Dir::Cache=${STAGE}/cache -o APT::Sandbox::User=root -o Acquire::Languages=none`;
  return [
    "set -eu",
    "umask 022",
    "export DEBIAN_FRONTEND=noninteractive",
    `rm -rf ${STAGE} /opt/camelrun-base`,
    `mkdir -p ${STAGE}/lists/partial ${STAGE}/cache/archives/partial ${STAGE}/none`,
    fetchVerified("/daemon", `${STAGE}/daemon`, m.daemon.sha256, m.daemon.size),
    fetchVerified("/tools", `${STAGE}/tools.tar`, m.tools.sha256, m.tools.size),
    `echo "${m.daemon.sha256}  ${STAGE}/daemon" | sha256sum -c --quiet -`,
    `echo "${m.tools.sha256}  ${STAGE}/tools.tar" | sha256sum -c --quiet -`,
    `tar -x -f ${STAGE}/tools.tar -C /opt`,
    `rm -f ${STAGE}/tools.tar`,
    `echo "deb [trusted=yes] file:/opt/camelrun-base/repo ./" > ${STAGE}/local.list`,
    `apt-get ${apt} update -qq`,
    `apt-get ${apt} install -y -qq --no-install-recommends ${m.tools.packages.join(" ")} >/dev/null`,
    // Our pinned Node.js release (the official tarball, byte for byte) over the stock one, same layout under /usr/local.
    ...(ourNode ? [
      "rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/include/node",
      "tar -xJ -f /opt/camelrun-base/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner",
      "rm -f /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md",
    ] : []),
    `install -m 0755 -o root -g root ${STAGE}/daemon ${DAEMON_PATH}`,
    `printf '%s\\n' '${JSON.stringify({ key, daemon: m.daemon.sha256, tools: m.tools.sha256, protocol: DAEMON_PROTOCOL, ...(opts.variant ? { variant: opts.variant } : {}) })}' > /etc/camelrun-base.json`,
    `rm -rf /opt/camelrun-base ${STAGE} /var/cache/apt/archives/*.deb /var/lib/apt/lists/*`,
    'test "$(id -u node)" = 1000 && test "$(id -g node)" = 1000',
    "test ! -e /etc/ld.so.preload",
    `test "$(${DAEMON_PATH} digest)" = "${m.daemon.sha256}"`,
    `${DAEMON_PATH} ready`,
    ...(ourNode ? [`test "$(node --version)" = "v${m.tools.node}"`] : []),
  ].join("\n");
}

// ---- The registry (a CamelfsContainerDO in the "base-registry" role) ----

export type BaseState = "building" | "ready" | "failed";
/** A test-hook build variant (pilot only): "stock-node" keeps the stock image's Node.js. */
export type BaseVariant = "stock-node";

export interface BaseRow {
  key: string;
  generation: number;
  state: BaseState;
  workflowId: string;
  reason: string;
  variant?: BaseVariant;
  /** After a failed restore: rebuild the environments built on the previous snapshot once this one is ready. */
  rebuildEnvironments: boolean;
  snapshot?: { id: string; size: number };
  stock?: string;
  versions?: string;
  buildStartedAt: number;
  builtAt?: number;
  buildMs?: number;
  error?: string;
  lastRestoreAt?: number;
  lastCanary?: { at: number; ok: boolean; ms: number; error?: string };
  updatedAt: number;
}

export interface BaseStatus {
  key: string;
  state: BaseState;
  generation: number;
  snapshotId?: string;
  snapshotBytes?: number;
  builtAt?: number;
  buildMs?: number;
  stock?: string;
  error?: string;
  lastCanary?: BaseRow["lastCanary"];
  workflowId: string;
  variant?: BaseVariant;
}

/** A build that has neither finished nor failed in this long is started again (its Workflow was lost). */
export const BASE_BUILD_STALE_MS = 25 * 60_000;
/** A failed build is retried by the next tick or boot at most this often. */
export const BASE_RETRY_MIN_MS = 10 * 60_000;
/** A boot's report of a failed restore makes the registry test the snapshot at most this often. */
export const BASE_VERIFY_MIN_MS = 5 * 60_000;
/** The canary restores at least this often even without a cron tick (the 30-day TTL is refreshed by every restore). */
export const BASE_REFRESH_MS = 7 * 24 * 3600_000;

export function baseStatusOf(row: BaseRow): BaseStatus {
  return {
    key: row.key,
    state: row.state,
    generation: row.generation,
    workflowId: row.workflowId,
    ...(row.variant ? { variant: row.variant } : {}),
    ...(row.state === "ready" && row.snapshot ? { snapshotId: row.snapshot.id, snapshotBytes: row.snapshot.size } : {}),
    ...(row.builtAt ? { builtAt: row.builtAt } : {}),
    ...(row.buildMs !== undefined ? { buildMs: row.buildMs } : {}),
    ...(row.stock ? { stock: row.stock } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.lastCanary ? { lastCanary: row.lastCanary } : {}),
  };
}

/**
 * The registry's state changes, on its storage (one row per base key). Each returns the row and whether a build
 * Workflow must be started for it (the caller creates the instance `row.workflowId`, joining one that exists).
 */
export class BaseRegistry {
  private readonly storage: DurableObjectStorage;

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
  }

  private static rowKey(key: string): string {
    return `base-row:${key}`;
  }

  get(key: string): Promise<BaseRow | undefined> {
    return this.storage.get<BaseRow>(BaseRegistry.rowKey(key));
  }

  private async put(row: BaseRow): Promise<BaseRow> {
    await this.storage.put(BaseRegistry.rowKey(row.key), row);
    return row;
  }

  private async building(key: string, generation: number, reason: string, rebuildEnvironments: boolean, now: number, prev?: BaseRow, variant?: BaseVariant): Promise<BaseRow> {
    return {
      ...(variant ? { variant } : {}),
      key,
      generation,
      state: "building",
      workflowId: await baseWorkflowId(key, generation),
      reason,
      rebuildEnvironments,
      buildStartedAt: now,
      updatedAt: now,
      ...(prev?.lastCanary ? { lastCanary: prev.lastCanary } : {}),
    };
  }

  /** The key's base, starting its first build, retrying a failed one (rate-limited) or restarting a lost one. */
  async ensure(key: string, reason: string, now = Date.now(), opts: { force?: boolean; variant?: BaseVariant } = {}): Promise<{ row: BaseRow; start: boolean }> {
    const row = await this.get(key);
    if (!row) return { row: await this.put(await this.building(key, 1, reason, false, now)), start: true };
    const retry = row.state === "failed" && (opts.force || now - row.updatedAt >= BASE_RETRY_MIN_MS);
    const stale = row.state === "building" && now - row.buildStartedAt > BASE_BUILD_STALE_MS;
    const forced = opts.force && row.state === "ready";
    if (retry || stale || forced) {
      return { row: await this.put(await this.building(key, row.generation + 1, reason, row.rebuildEnvironments || forced === true, now, row, opts.variant)), start: true };
    }
    // A build in progress is joined: its Workflow may have been created by the caller that lost a race, so create-if-absent again.
    return { row, start: row.state === "building" };
  }

  /**
   * The snapshot no longer restores (a stock image update, the 30-day expiry): build a new generation, and rebuild the
   * environments built on the old one once it is ready. A report about another snapshot than the current is stale.
   */
  async invalidate(key: string, snapshotId: string, reason: string, now = Date.now()): Promise<{ row: BaseRow | undefined; start: boolean }> {
    const row = await this.get(key);
    if (!row || row.state !== "ready" || row.snapshot?.id !== snapshotId) return { row, start: false };
    return { row: await this.put(await this.building(key, row.generation + 1, reason, true, now, row)), start: true };
  }

  async recordReady(input: {
    key: string; generation: number; snapshot: { id: string; size: number }; stock?: string; versions?: string; buildMs: number;
  }, now = Date.now()): Promise<{ recorded: boolean; rebuildEnvironments: boolean }> {
    const row = await this.get(input.key);
    // Another generation superseded this build meanwhile (a later invalidation): its snapshot is not the base.
    if (!row || row.generation !== input.generation) return { recorded: false, rebuildEnvironments: false };
    await this.put({
      ...row,
      state: "ready",
      snapshot: input.snapshot,
      ...(input.stock ? { stock: input.stock } : {}),
      ...(input.versions ? { versions: input.versions } : {}),
      builtAt: now,
      buildMs: input.buildMs,
      error: undefined,
      lastRestoreAt: now,
      updatedAt: now,
      rebuildEnvironments: false,
    });
    return { recorded: true, rebuildEnvironments: row.rebuildEnvironments };
  }

  async recordFailed(key: string, generation: number, error: string, now = Date.now()): Promise<boolean> {
    const row = await this.get(key);
    if (!row || row.generation !== generation || row.state !== "building") return false;
    await this.put({ ...row, state: "failed", error: error.slice(0, 2000), updatedAt: now });
    return true;
  }

  async recordCanary(key: string, result: { ok: boolean; ms: number; error?: string; snapshotId: string }, now = Date.now()): Promise<void> {
    const row = await this.get(key);
    if (!row || row.snapshot?.id !== result.snapshotId) return;
    await this.put({
      ...row,
      lastCanary: { at: now, ok: result.ok, ms: result.ms, ...(result.error ? { error: result.error.slice(0, 500) } : {}) },
      ...(result.ok ? { lastRestoreAt: now } : {}),
      updatedAt: now,
    });
  }

  /** Test hook only (`baseTestInvalidate`): the ready row points at another snapshot id, as if its snapshot expired. */
  async replaceSnapshotIdForTest(key: string, snapshotId: string): Promise<BaseRow> {
    const row = await this.get(key);
    if (!row || row.state !== "ready" || !row.snapshot) throw new ApiError(409, "base_not_ready", `base ${key} is not ready`);
    return this.put({ ...row, snapshot: { ...row.snapshot, id: snapshotId }, updatedAt: Date.now() });
  }

  /** Environments built on a base snapshot, so a rebuilt base can rebuild them. */
  async registerEnvironment(tenantId: string, envKey: string): Promise<void> {
    await this.storage.put(`base-env:${tenantId}:${envKey}`, { tenantId, envKey });
  }

  async environments(): Promise<Array<{ tenantId: string; envKey: string }>> {
    const rows = await this.storage.list<{ tenantId: string; envKey: string }>({ prefix: "base-env:" });
    return [...rows.values()];
  }
}

// ---- Worker side ----

function registry(env: Env) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (!ns || env.CAMELFS_CONTAINER_URL) {
    throw new ApiError(501, "camelfs_base_unsupported", "CAMELFS_BASE=snapshot needs the Cloudflare Containers backend");
  }
  return ns.get(ns.idFromName(BASE_REGISTRY_NAME));
}

/** The isolate's last ready base: a boot does not call the registry for it more than once a minute. */
let cachedBase: { ref: BaseRef; until: number } | null = null;
const BASE_CACHE_MS = 60_000;

/** Forgets the isolate's cached base (after a failed restore, or in tests). */
export function forgetCachedBase(): void {
  cachedBase = null;
}

/**
 * The ready base snapshot a VM without an environment boots from. A build in progress (the first after a deploy, or
 * a rebuild) is waited for up to `waitMs`, then the boot fails with `503 sandbox_base_rebuilding`; a failed build fails
 * it with `503 sandbox_base_failed`. Never another image.
 */
export async function resolveBaseSnapshot(env: Env, waitMs: number): Promise<BaseRef> {
  const key = await baseKey();
  const now = Date.now();
  if (cachedBase && cachedBase.ref.key === key && cachedBase.until > now) return cachedBase.ref;
  const stub = registry(env);
  const deadline = now + waitMs;
  let delay = 1_000;
  let waited = false;
  for (;;) {
    const status = await stub.baseEnsure({ key, reason: "boot" }) as BaseStatus;
    if (status.state === "ready" && status.snapshotId) {
      const ref = { key, snapshotId: status.snapshotId };
      cachedBase = { ref, until: Date.now() + BASE_CACHE_MS };
      if (waited) console.log(JSON.stringify({ event: "camelfs_base_waited", key, waitedMs: Date.now() - now }));
      return ref;
    }
    if (status.state === "failed") {
      throw new ApiError(503, "sandbox_base_failed",
        `The sandbox base snapshot ${key} failed to build (${(status.error ?? "no detail").slice(0, 300)}); it is retried ` +
        "automatically. Operators can set CAMELFS_BASE=image to boot from the image meanwhile");
    }
    if (Date.now() + delay > deadline) {
      throw new ApiError(503, "sandbox_base_rebuilding",
        `The sandbox base snapshot ${key} is being built (after a deploy or a Cloudflare image update; about 1-2 minutes); retry shortly`);
    }
    if (!waited) console.log(JSON.stringify({ event: "camelfs_base_wait", key, generation: status.generation }));
    waited = true;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 5_000);
  }
}

/** A VM could not start from the base snapshot: the registry tests it and, if it no longer restores, rebuilds it. */
export async function reportBaseRestoreFailed(env: Env, ref: BaseRef, error: string): Promise<void> {
  forgetCachedBase();
  await registry(env).baseRestoreFailed({ key: ref.key, snapshotId: ref.snapshotId, error: error.slice(0, 500) });
}

/**
 * The scheduled tick (every 15 minutes in production): make sure the current key has a base (the first tick after a
 * deploy that changed it builds it), and run the canary restore once an hour (the tick in the first quarter of the hour),
 * or when the last restore is a week old. A no-op unless `CAMELFS_BASE=snapshot`.
 */
export async function runBaseSnapshotTick(env: Env, scheduledTime: number): Promise<void> {
  if (camelfsBaseMode(env) !== "snapshot" || !env.CAMELFS_CONTAINER_DO || env.CAMELFS_CONTAINER_URL) return;
  const key = await baseKey();
  const hourly = new Date(scheduledTime).getUTCMinutes() < 15;
  await registry(env).baseTick({ key, canary: hourly });
}
