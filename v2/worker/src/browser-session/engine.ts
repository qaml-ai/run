/**
 * Builds an agent's BrowserSessionManager from what the pi engine has: the env, the object's SQLite and alarm, the
 * agent's config and repository, the tenant's provider records, and the engine's browser billing.
 */
import { Buffer } from "node:buffer";
import type { BrowserUsage } from "../browser.ts";
import { CamelFsClient, normalizeRepoPath } from "../camelfs.ts";
import type { CdpEndpoint } from "../lib/cdp.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { TenantDO } from "../tenant-do.ts";
import { ApiError, type AgentConfig, type Env, type RpcStub } from "../types.ts";
import { credentialFromRecord, CREDENTIAL_PROVIDER_PREFIX } from "./origin-credentials.ts";
import { browserUseDriver } from "./providers/browser-use.ts";
import { cdpDriver, chromiumBindingDriver, kitesurfDriver, type BrowserSessionEnv } from "./drivers.ts";
import { type SessionManagerHost, BrowserSessionManager, type BrowserSessionSettings, type SessionBill } from "./manager.ts";
import type { SessionUsageIdentity } from "./store.ts";

export type { BrowserSessionManager };

/** The AgentDO alarm job that reaps idle sessions and retries pending session bills. */
export const BROWSER_REAP_JOB = "camelrun_browser_reap";

export interface BrowserSessionEngineDeps {
  onLimitRefusal?: SessionManagerHost["onLimitRefusal"];
  env: Env;
  sql: SqlStorage;
  alarmJobs: AlarmJobs;
  getConfig: () => AgentConfig;
  keyScope: () => string | null;
  cdpEndpoint: () => Promise<CdpEndpoint>;
  admitPaidBrowser: () => Promise<void>;
  onUsage: (usage: BrowserUsage, ref: string, bill: SessionBill) => void;
  usageIdentity: (runId: string | null) => SessionUsageIdentity | null;
  ensureRepo: () => Promise<{ repoId: string; lineage: string; branch: string }>;
  onFilesChanged: (files: string[]) => void;
  onRepoCommit: (tenantId: string, repoId: string, commit: string) => void | Promise<void>;
}

/** Loopback pages and credential origins: tests only, never where production config is set. */
export function browserLoopbackAllowed(env: Pick<Env, "CAMELFS_BACKEND" | "STRIPE_MODE"> & { BROWSER_ALLOW_LOOPBACK?: string }): boolean {
  return env.BROWSER_ALLOW_LOOPBACK === "1" && env.CAMELFS_BACKEND !== "cloudflare" && env.STRIPE_MODE !== "live";
}

export function createBrowserSessionManager(d: BrowserSessionEngineDeps): BrowserSessionManager {
  const env = d.env as unknown as BrowserSessionEnv & Env & { BROWSER_ALLOW_LOOPBACK?: string };
  const allowLoopback = browserLoopbackAllowed(env);
  const tenant = () => d.env.TENANT_DO.get(d.env.TENANT_DO.idFromName(d.getConfig().tenantId)) as unknown as RpcStub<TenantDO>;
  return new BrowserSessionManager({
    sql: d.sql,
    env,
    allowLoopback,
    settings: (): BrowserSessionSettings => d.getConfig().browser ?? { provider: "cloudflare" },
    onLimitRefusal: d.onLimitRefusal,
    async driver(provider, engine, state, options, runId) {
      if (provider === "browser-use") {
        return browserUseDriver(env, options ?? {}, d.keyScope(), (scope) => tenant().getProviderSecret(provider, scope), state, {},
          () => d.onLimitRefusal?.(runId ?? null, "browser_use_limit"));
      }
      if (provider === "cdp") return cdpDriver(await d.cdpEndpoint());
      if (engine === "chromium") return chromiumBindingDriver(env);
      if (engine === "kitesurf") return kitesurfDriver(env);
      throw new ApiError(500, "invalid_browser_engine", `no browser driver for ${provider}/${engine}`);
    },
    async credentialRecord(name) {
      let rec;
      try {
        rec = await tenant().getProviderSecret(`${CREDENTIAL_PROVIDER_PREFIX}${name}`, d.keyScope());
      } catch {
        throw new ApiError(503, "browser_credential_lookup_failed", "browser_credential_lookup_failed: could not read this account's browser credentials; try again");
      }
      return rec ? credentialFromRecord(name, rec, allowLoopback) : null;
    },
    admitPaidBrowser: d.admitPaidBrowser,
    tenantSessions: {
      acquire: (sessionId, ttlMs) => tenant().acquireBrowserSessionLease(d.getConfig().id, sessionId, ttlMs),
      release: (sessionId) => tenant().releaseBrowserSessionLease(d.getConfig().id, sessionId),
    },
    onUsage: d.onUsage,
    usageIdentity: d.usageIdentity,
    isRunSettled(runId) {
      const run = d.sql.exec<{ status: string }>("SELECT status FROM runs WHERE id = ?1", runId).toArray()[0];
      return !run || ["completed", "failed", "cancelled"].includes(run.status);
    },
    async scheduleReap(at) {
      const existing = d.alarmJobs.get(BROWSER_REAP_JOB);
      if (existing && existing.retry === "retry" && existing.time <= at) {
        if (existing.time > Date.now()) return;
        if (at <= Date.now()) {
          await d.alarmJobs.rearm();
          return;
        }
      }
      await d.alarmJobs.push({ id: BROWSER_REAP_JOB, fn: BROWSER_REAP_JOB, time: at, retry: "retry" });
    },
    async readWorkspaceFile(rawPath) {
      const path = normalizeRepoPath(rawPath);
      const { lineage, branch } = await d.ensureRepo();
      const cfs = new CamelFsClient(d.env, d.getConfig().tenantId);
      let res;
      try {
        res = await cfs.read(lineage, { at: branch, path });
      } catch (err) {
        throw new ApiError(404, "file_not_found", `file_not_found: could not read ${path} from the workspace (${err instanceof Error ? err.message : String(err)})`);
      }
      const base64 = res.base64 ?? Buffer.from(res.content ?? "", "utf8").toString("base64");
      return { name: path.split("/").pop() || "file", base64, size: res.size };
    },
    async writeWorkspaceFile(rawPath, base64, message) {
      const path = normalizeRepoPath(rawPath);
      const cfg = d.getConfig();
      const { repoId, lineage, branch } = await d.ensureRepo();
      const cfs = new CamelFsClient(d.env, cfg.tenantId);
      const out = await cfs.write(lineage, { ref: branch, holder: cfg.id, author: `agent:${cfg.id}`, message, puts: [{ path, base64, mode: 0o644 }] });
      d.onFilesChanged(out.changed);
      await d.onRepoCommit(cfg.tenantId, repoId, out.commit);
      return path;
    },
  });
}
