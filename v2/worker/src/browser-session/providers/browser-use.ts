import type { BrowserUseOptions } from "../../browser.ts";
import { openWorkersCdpSocket, type CdpSocketOpener } from "../../lib/cdp.ts";
import { apiError, FetchError, fetchChecked, withTimeout } from "../../lib/reliable.ts";
import type { Env } from "../../types.ts";
import { connectCdp, type SessionDriver } from "../drivers.ts";
import type { BrowserViewport, ProviderState } from "../store.ts";

const BROWSERS = "https://api.browser-use.com/api/v4/browsers";

interface BrowserUseSession {
  id: string;
  status: "active" | "stopped";
  cdpUrl?: string;
  liveUrl?: string;
  timeoutAt?: string;
  finishedAt?: string;
  metadata?: Record<string, string>;
  proxyUsedMb?: string;
  browserCost?: string;
}

type Transport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const lost = () => apiError("browser_session_lost", "browser_session_lost: Browser Use session stopped or expired. Open a new session.");
const unavailable = () => apiError("browser_session_unavailable", "browser_session_unavailable: Browser Use did not return a valid response");

/** Never propagate transport errors or upstream bodies. Either may include signed URLs or authentication headers. */
export function browserUseClient(apiKey: string, transport?: Transport, onLimitRefusal?: () => void) {
  async function request<T = BrowserUseSession>(method: "GET" | "PATCH" | "POST", id?: string, body?: object, query = ""): Promise<T | null> {
    try {
      const res = await fetchChecked(id ? BROWSERS + "/" + encodeURIComponent(id) : BROWSERS + query, {
        label: "Browser Use " + method,
        timeoutMs: 30_000,
        maxBytes: 1 << 20,
        fetch: transport,
        init: {
          method,
          redirect: "error",
          headers: { "X-Browser-Use-API-Key": apiKey, "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
      });
      if (method === "PATCH" && !res.bytes.length) return null;
      const data = res.json<T>();
      if (!data || typeof data !== "object") throw unavailable();
      return data;
    } catch (err) {
      if (err instanceof FetchError) {
        if (err.kind === "timeout") throw apiError("browser_timeout", "browser_timeout: Browser Use request timed out");
        if (method === "PATCH" && (err.status === 404 || err.status === 410 ||
          ([400, 409, 422].includes(err.status ?? 0) && /already (?:been )?stopped/i.test(err.body ?? "")))) return null;
        switch (err.status) {
          case 401: throw apiError("browser_provider_not_configured", "browser_provider_not_configured: Browser Use rejected the API key");
          case 402: throw apiError("browser_provider_billing", "browser_provider_billing: Browser Use credits exhausted or key spend limit reached");
          case 403: throw apiError("browser_provider_forbidden", "browser_provider_forbidden: Browser Use denied this operation or timeout");
          case 404:
          case 410:
            if (method === "GET") throw lost();
            throw apiError("invalid_request", "invalid_request: Browser Use profile not found");
          case 422: throw apiError("invalid_request", "invalid_request: Browser Use rejected the browser settings");
          case 429:
            try { onLimitRefusal?.(); } catch { /* best effort */ }
            throw apiError("browser_session_limit", "browser_session_limit: Browser Use concurrency limit reached");
        }
      }
      throw unavailable();
    }
  }

  async function read(id: string) {
    const session = await request("GET", id);
    if (!session || session.id !== id) throw unavailable();
    return session;
  }

  return {
    async find(creationId: string) {
      const query = new URLSearchParams({ metadata: "camelRunCreationId=" + creationId });
      const list = await request<{ items: BrowserUseSession[] }>("GET", undefined, undefined, "?" + query);
      return list?.items.find(item => item.metadata?.camelRunCreationId === creationId &&
        typeof item.id === "string" && /^[a-zA-Z0-9_-]+$/.test(item.id));
    },
    async create(options: BrowserUseOptions, viewport: BrowserViewport, creationId: string = crypto.randomUUID()) {
      const session = await request("POST", undefined, {
        metadata: { camelRunCreationId: creationId },
        timeout: options.timeoutMinutes,
        proxyCountryCode: options.proxyCountryCode,
        profileId: options.profileId,
        solveCaptchas: options.solveCaptchas,
        enableRecording: options.enableRecording,
        browserScreenWidth: viewport.width,
        browserScreenHeight: viewport.height,
        allowResizing: false,
      });
      if (!session || typeof session.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(session.id)) throw unavailable();
      return session;
    },
    async get(id: string) {
      const session = await read(id);
      if (session.status === "stopped") throw lost();
      return session;
    },
    async stop(id: string) {
      let result;
      try {
        result = await request("PATCH", id, { action: "stop" });
      } catch (err) {
        // The stop may have committed before the connection failed.
        const session = await read(id).catch(() => null);
        if (session?.status === "stopped") return session;
        throw err;
      }
      if (result?.status === "active") throw unavailable();
      if (result?.finishedAt) return result;
      // A repeated stop may only acknowledge that the session already ended.
      const session = await read(id).catch(() => null);
      return session?.status === "stopped" ? { ...result, ...session } : result;
    },
  };
}

type KeyEnv = Pick<Env, "BROWSER_USE_API_KEY" | "BROWSER_USE_PRICE_PER_HOUR_USD">;

/** Pin the credential source across reconnects, alarm retries and changes to the agent's key scope. */
export async function browserUseDriver(
  env: KeyEnv,
  options: BrowserUseOptions,
  scope: string | null,
  lookup: (scope: string | null) => Promise<{ apiKey: string } | null>,
  previous?: ProviderState,
  test: { transport?: Transport; openSocket?: CdpSocketOpener } = {},
  onLimitRefusal?: () => void,
): Promise<SessionDriver> {
  const keyScope = previous ? previous.keyScope : scope;
  let record;
  try {
    record = previous?.billing === "platform" ? null : await lookup(keyScope);
  } catch {
    throw apiError("browser_provider_lookup_failed", "browser_provider_lookup_failed: could not read the Browser Use record");
  }
  const billing = previous?.billing ?? (record ? "tenant" : "platform");
  const apiKey = (billing === "tenant" ? record?.apiKey : env.BROWSER_USE_API_KEY)?.trim();
  const usdPerHour = billing === "tenant" ? 0 : Number(env.BROWSER_USE_PRICE_PER_HOUR_USD);
  // Existing sessions must still be stoppable after the deployment removes or changes its price.
  if (!apiKey || (!previous && billing === "platform" && (keyScope || !Number.isFinite(usdPerHour) || usdPerHour <= 0))) {
    const route = keyScope ? `/v2/key-scopes/${keyScope}/providers/browser-use` : "/v2/providers/browser-use";
    throw apiError("browser_provider_not_configured", `browser_provider_not_configured: PUT ${route} with a Browser Use apiKey. Platform sessions require both BROWSER_USE_API_KEY and a positive BROWSER_USE_PRICE_PER_HOUR_USD.`);
  }
  if (!previous && billing === "platform" && options.profileId) {
    throw apiError("invalid_request", "Browser Use profileId requires your own Browser Use key. Use profile for agent-local storage.");
  }
  const client = browserUseClient(apiKey, test.transport, onLimitRefusal);
  const state = previous ?? {
    billing, keyScope,
    expiresAt: Date.now() + (options.timeoutMinutes ?? 60) * 60_000,
    proxyCountryCode: options.proxyCountryCode === undefined ? "us" : options.proxyCountryCode,
  };
  let current: BrowserUseSession | undefined;
  const secrets = [apiKey];
  return {
    provider: "browser-use",
    engine: "chromium",
    billing,
    usdPerHour,
    persistent: true,
    liveView: true,
    secrets,
    state,
    get liveUrl() { return current?.liveUrl; },
    async reconcileCreate(creationId) {
      const session = await client.find(creationId);
      if (!session) return false;
      if (session.status !== "stopped") await client.stop(session.id);
      return true;
    },
    async acquire(_keepAlive, viewport, creationId) {
      if (!viewport) throw unavailable();
      current = await client.create(options, viewport, creationId);
      const timeout = Date.parse(current.timeoutAt ?? "");
      if (Number.isFinite(timeout)) state.expiresAt = timeout;
      return current.id;
    },
    async connect(id) {
      if (!id) throw lost();
      current = current ?? await client.get(id);
      if (current.status === "stopped") throw lost();
      const url = current.cdpUrl;
      if (current.status !== "active" || typeof url !== "string" || !/^wss:\/\//i.test(url) || !URL.canParse(url)) throw unavailable();
      const endpoint = new URL(url);
      secrets.push(url, endpoint.password, ...endpoint.searchParams.values());
      if (typeof current.liveUrl !== "string" || !/^https:\/\//i.test(current.liveUrl) || !URL.canParse(current.liveUrl) ||
          current.liveUrl.includes(apiKey) || current.liveUrl === url.replace(/^wss:/i, "https:")) delete current.liveUrl;
      return connectCdp({ url }, () => apiError("browser_cdp_connect_failed", "browser_cdp_connect_failed: could not connect to Browser Use"),
        (target) => withTimeout((signal) => (test.openSocket ?? openWorkersCdpSocket)(target, signal), 30_000, "Browser Use CDP"));
    },
    async release(id) {
      if (!id) return;
      const result = await client.stop(id);
      const finishedAt = Date.parse(result?.finishedAt ?? "");
      // An idempotent stop alone confirms cleanup, but billing still needs the finish time.
      if (!Number.isFinite(finishedAt)) throw unavailable();
      state.finishedAt = finishedAt;
      for (const k of ["proxyUsedMb", "browserCost"] as const) {
        const value = result?.[k];
        if (value != null && /^\d+(?:\.\d+)?$/.test(String(value))) state[k] = String(value);
      }
    },
    recordedTimes: async () => null,
  };
}
