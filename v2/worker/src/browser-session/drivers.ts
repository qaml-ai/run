/**
 * How a browser session reaches its browser. One driver per provider and engine, chosen at `browser_open` and never
 * changed afterwards:
 *
 * - `cloudflare` + `chromium`: a Browser Run session through the `BROWSER` binding (`acquire` with `keepAlive`, then
 *   `connectSession` per connection). The browser keeps its tabs, cookies and page state between connections until it
 *   is closed or idle for `keepAlive`, so a reconnect resumes.
 * - `cloudflare` + `kitesurf`: Browser Run's CDP endpoint with `browser=kitesurf`. Kitesurf is stateless: the session
 *   lives as long as the WebSocket and cannot be acquired with a keep-alive (Browser Run refuses `keep_alive` with
 *   `browser=kitesurf`), and the binding has no Kitesurf sessions. It needs `BROWSER_RUN_ACCOUNT_ID` and
 *   `BROWSER_RUN_API_TOKEN` (a token with only the Browser Run Write permission). After a lost connection the session is rebuilt
 *   (cookies, localStorage, URL) and the result says so.
 * - `cdp`: the tenant's own browser over its DevTools WebSocket (Browserbase, Steel, Browserless...). Its network,
 *   lifetime and bill are the tenant's; a reconnect that no longer finds the session's tab rebuilds it, as for Kitesurf.
 */
import { browserRunSessions } from "../bindings/browser.ts";
import type { BrowserEngine, BrowserEnv, BrowserProviderId, BrowserResultEngine } from "../browser.ts";
import { adaptWebSocket, openWorkersCdpSocket, type CdpEndpoint, type CdpSocket, type CdpSocketOpener } from "../lib/cdp.ts";
import { ApiError } from "../types.ts";

export interface BrowserSessionEnv extends BrowserEnv {
  /** Kitesurf sessions: the Cloudflare account and an API token with only the Browser Run Write permission. */
  BROWSER_RUN_ACCOUNT_ID?: string;
  BROWSER_RUN_API_TOKEN?: string;
  /** Tests only (never in production): the base of the Browser Run CDP endpoint instead of api.cloudflare.com. */
  BROWSER_RUN_API_BASE?: string;
  VAULT_SECRET: string;
}

export interface SessionDriver {
  readonly provider: BrowserProviderId;
  readonly engine: BrowserResultEngine;
  readonly billing: "platform" | "tenant";
  /** Tabs, cookies and page state survive a disconnect (reconnecting resumes rather than rebuilds). */
  readonly persistent: boolean;
  /** Browser Run Live View (`Cloudflare.getLiveView`) is available. */
  readonly liveView: boolean;
  /** Starts the browser; answers its Browser Run session id, or null when the connection is the session. */
  acquire(keepAliveMs: number): Promise<string | null>;
  connect(remoteId: string | null): Promise<CdpSocket>;
  /** Ends the browser (best effort; Browser Run also closes an idle session itself after its keep-alive). */
  release(remoteId: string | null): Promise<void>;
  /** Browser Run's recorded start and end of the session, when it reports them. */
  recordedTimes(remoteId: string | null): Promise<{ startTime?: number; endTime?: number } | null>;
}

/** Browser Run's keep-alive bounds (ms): 10 s to 20 min. */
export const KEEP_ALIVE_BOUNDS = { min: 10_000, max: 20 * 60_000 };

function isProduction(env: BrowserSessionEnv): boolean {
  return env.CAMELFS_BACKEND === "cloudflare" || env.STRIPE_MODE === "live";
}

export function chromiumBindingDriver(env: BrowserSessionEnv): SessionDriver {
  const sessions = () => browserRunSessions(env);
  return {
    provider: "cloudflare",
    engine: "chromium",
    billing: "platform",
    persistent: true,
    liveView: true,
    async acquire(keepAliveMs) {
      const keepAlive = Math.max(KEEP_ALIVE_BOUNDS.min, Math.min(KEEP_ALIVE_BOUNDS.max, Math.round(keepAliveMs)));
      try {
        const { sessionId } = await sessions().acquire({ keepAlive });
        return sessionId;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new ApiError(503, "browser_session_unavailable", `browser_session_unavailable: Browser Run could not start a Chromium session (${err instanceof Error ? err.message : String(err)})`);
      }
    },
    async connect(remoteId) {
      if (!remoteId) throw new ApiError(500, "browser_session_lost", "browser_session_lost: the session has no Browser Run session id");
      let res: Response;
      try {
        const conn = await sessions().connectSession(remoteId);
        res = await conn.webSocket.fetch("https://browser-binding.invalid", { headers: { Upgrade: "websocket" } });
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new ApiError(410, "browser_session_lost", `browser_session_lost: could not reconnect to the Browser Run session (${err instanceof Error ? err.message : String(err)}); it may have closed after its idle timeout. Open a new session.`);
      }
      const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
      if (!ws) {
        await res.body?.cancel().catch(() => {});
        throw new ApiError(410, "browser_session_lost", `browser_session_lost: Browser Run answered HTTP ${res.status} instead of a WebSocket; the session may have closed. Open a new session.`);
      }
      (ws as WebSocket & { accept(): void }).accept();
      return adaptWebSocket(ws);
    },
    async release(remoteId) {
      if (remoteId) await sessions().closeSession(remoteId);
    },
    async recordedTimes(remoteId) {
      if (!remoteId) return null;
      const b = sessions();
      let s = typeof b.getSession === "function" ? await b.getSession(remoteId) : null;
      if (!s?.endTime && typeof b.history === "function") {
        // A closed session may be gone from getSession; history() keeps its start and end.
        s = (await b.history({ limit: 100 })).find((h) => h.sessionId === remoteId) ?? s;
      }
      return s ? { ...(s.startTime ? { startTime: s.startTime } : {}), ...(s.endTime ? { endTime: s.endTime } : {}) } : null;
    },
  };
}

export function kitesurfDriver(env: BrowserSessionEnv, options: { openSocket?: CdpSocketOpener } = {}): SessionDriver {
  const account = env.BROWSER_RUN_ACCOUNT_ID?.trim();
  const token = env.BROWSER_RUN_API_TOKEN?.trim();
  if (!account || !token) {
    const missing = [!account ? "BROWSER_RUN_ACCOUNT_ID" : "", !token ? "BROWSER_RUN_API_TOKEN" : ""].filter(Boolean).join(" and ");
    console.error(JSON.stringify({ event: "browser_kitesurf_sessions_not_configured", missing }));
    throw new ApiError(
      400,
      "browser_engine_unsupported",
      `browser_engine_unsupported: interactive Kitesurf sessions are not configured on this deployment (missing ${missing}: Kitesurf sessions go through Browser Run's CDP endpoint, which needs the account id and an API token). Open the session with engine: "chromium".`,
    );
  }
  const base = env.BROWSER_RUN_API_BASE && !isProduction(env) ? env.BROWSER_RUN_API_BASE.replace(/\/+$/, "") : "https://api.cloudflare.com";
  const endpoint: CdpEndpoint = {
    url: `${base}/client/v4/accounts/${encodeURIComponent(account)}/browser-run/devtools/browser?browser=kitesurf`,
    headers: { Authorization: `Bearer ${token}` },
  };
  const open = options.openSocket ?? openWorkersCdpSocket;
  return {
    provider: "cloudflare",
    engine: "kitesurf",
    billing: "platform",
    persistent: false,
    liveView: false,
    acquire: async () => null,
    connect: async () => {
      try {
        return await open(endpoint);
      } catch (err) {
        throw new ApiError(503, "browser_session_unavailable", `browser_session_unavailable: could not open a Kitesurf session (${err instanceof Error ? err.message : String(err)})`);
      }
    },
    release: async () => {},
    recordedTimes: async () => null,
  };
}

export function cdpDriver(endpoint: CdpEndpoint, options: { openSocket?: CdpSocketOpener } = {}): SessionDriver {
  const open = options.openSocket ?? openWorkersCdpSocket;
  return {
    provider: "cdp",
    engine: "cdp",
    billing: "tenant",
    persistent: false,
    liveView: false,
    acquire: async () => null,
    connect: async () => {
      try {
        return await open(endpoint);
      } catch (err) {
        throw new ApiError(502, "browser_cdp_connect_failed", `browser_cdp_connect_failed: could not reach the account's CDP browser (${err instanceof Error ? err.message : String(err)})`);
      }
    },
    release: async () => {},
    recordedTimes: async () => null,
  };
}

/** The driver for a provider and engine (as stored on the session). */
export type DriverFactory = (provider: BrowserProviderId, engine: BrowserEngine | "cdp") => Promise<SessionDriver>;
