/**
 * Browser Run's Chromium sessions for the self-host BrowserShim (`shims.ts`): `acquire`, `connectSession`,
 * `closeSession` and `getSession`, on the operator's Chrome at `BROWSER_CDP_URL`.
 *
 * One `BrowserShimSessionDO` per session (named by its id) holds a browser context (`Target.createBrowserContext`)
 * that outlives connections, so tabs, cookies and page state survive a reconnect as on Browser Run. With no
 * connection open for the session's keep-alive, the context is disposed and the session ends; `getSession` reports
 * its start and end times (the Worker reconciles a session's bill against them).
 *
 * Every connection goes through `ScopedCdpProxy` (`cdp-scope.ts`), which keeps a session inside its own context on a Chrome that other
 * sessions share: new tabs open in it, `Target.getTargets` and target events show only its targets, a target or CDP
 * session of another context is "not found", and browser-level methods outside the few the Worker uses are refused.
 * Browser Run's own methods (`Cloudflare.getLiveView`, `Cloudflare.handoff`) answer `browser_live_view_unsupported`.
 */
import { DurableObject } from "cloudflare:workers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { DoSqlite } from "../worker/src/effect/do-sqlite.ts";
import { openWorkersCdpSocket, type CdpEndpoint, type CdpSocket } from "../worker/src/lib/cdp.ts";
import { cdpCommand, ScopedCdpProxy } from "./cdp-scope.ts";
import { resolveCdpEndpoint, shimCdpEndpoint, type ShimEnv } from "./shims.ts";

export interface ShimSessionInfo {
  sessionId: string;
  startTime: number;
  endTime?: number;
  closeReasonText?: string;
}

const SessionRecord = Schema.Struct({
  sessionId: Schema.String,
  startTime: Schema.Number,
  endTime: Schema.optionalKey(Schema.Number),
  closeReasonText: Schema.optionalKey(Schema.String),
  browserContextId: Schema.String,
  keepAliveMs: Schema.Number,
  lastActive: Schema.Number,
});
type SessionRecord = typeof SessionRecord.Type;
const decodeSession = Schema.decodeUnknownSync(Schema.UndefinedOr(SessionRecord));

const saveSession = Effect.fn("BrowserShimSession.save")(function* (storage: DurableObjectStorage, session: SessionRecord) {
  const db = yield* DoSqlite;
  // Keep the existing SQLite KV record readable by earlier releases.
  yield* db.transactionSync(() => storage.kv.put("session", session));
});

/** Browser Run's keep-alive bounds (ms), which `acquire` clamps to. */
export const SHIM_KEEP_ALIVE_BOUNDS = { min: 10_000, max: 20 * 60_000 };

const dataText = (data: unknown): string =>
  typeof data === "string" ? data : new TextDecoder().decode(data instanceof ArrayBuffer ? data : (data as ArrayBufferView));

class BrowserSessionRequest extends Context.Service<BrowserSessionRequest, {
  connect: () => Promise<Response>;
  upgrade?: Response;
}>()("camelrun/BrowserSessionRequest") {}

const sessionUpgrade = HttpRouter.middleware((next) => Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!(request.source instanceof Request)) return yield* next;
  if (request.headers.upgrade?.toLowerCase() !== "websocket") {
    return HttpServerResponse.text("expected a WebSocket upgrade", { status: 426 });
  }
  const state = yield* BrowserSessionRequest;
  const response = yield* Effect.promise(state.connect);
  if (response.status !== 101) return HttpServerResponse.fromWeb(response);
  // The native response carries the workerd WebSocket through the web handler boundary.
  state.upgrade = response;
  return HttpServerResponse.empty();
}), { global: true });
const { handler } = HttpRouter.toWebHandler(sessionUpgrade, { disableLogger: true });

export class BrowserShimSessionDO extends DurableObject<ShimEnv> {
  /** Open connections (in memory: an open WebSocket keeps this object alive). */
  private readonly live = new Set<() => void>();
  readonly #sqlite = DoSqlite.fromStorage(this.ctx.storage);

  private async endpoint(): Promise<CdpEndpoint> {
    const configured = shimCdpEndpoint(this.env, "chromium");
    if (!configured) {
      throw new Error("browser_not_configured: Chromium sessions on the self-host BrowserShim need a Chrome DevTools endpoint (set BROWSER_CDP_URL)");
    }
    return resolveCdpEndpoint(configured);
  }

  #record(): SessionRecord | undefined {
    return decodeSession(this.ctx.storage.kv.get("session"));
  }

  #save(rec: SessionRecord): void {
    Effect.runSync(saveSession(this.ctx.storage, rec).pipe(Effect.provide(this.#sqlite)));
  }

  async start(sessionId: string, keepAliveMs: number): Promise<ShimSessionInfo> {
    if (this.#record()) throw new Error(`browser_session_exists: self-hosted browser session ${sessionId} was already started`);
    const keepAlive = Math.max(SHIM_KEEP_ALIVE_BOUNDS.min, Math.min(SHIM_KEEP_ALIVE_BOUNDS.max, Math.round(Number(keepAliveMs) || 60_000)));
    // The context outlives this connection (disposeOnDetach: false) and every later one, until close().
    const created = await cdpCommand(await this.endpoint(), "Target.createBrowserContext", { disposeOnDetach: false });
    const browserContextId = typeof created.browserContextId === "string" ? created.browserContextId : "";
    if (!browserContextId) throw new Error("browser_session_unavailable: the browser created no browser context");
    const now = Date.now();
    const rec: SessionRecord = { sessionId, startTime: now, browserContextId, keepAliveMs: keepAlive, lastActive: now };
    this.#save(rec);
    await this.ctx.storage.setAlarm(now + keepAlive);
    return info(rec);
  }

  async info(): Promise<ShimSessionInfo | null> {
    const rec = this.#record();
    return rec ? info(rec) : null;
  }

  /** Ends the session: disposes its context (its tabs and cookies) and drops its connections. False if already over. */
  async close(reason: string): Promise<boolean> {
    const rec = this.#record();
    if (!rec || rec.endTime) return false;
    for (const drop of [...this.live]) drop();
    this.live.clear();
    let disposeError: string | undefined;
    try {
      await cdpCommand(await this.endpoint(), "Target.disposeBrowserContext", { browserContextId: rec.browserContextId });
    } catch (err) {
      // The browser may have restarted (the context is gone with it); the session is over either way, and says so.
      disposeError = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ event: "browser_shim_dispose_failed", sessionId: rec.sessionId, error: disposeError }));
    }
    this.#save({ ...rec, endTime: Date.now(), closeReasonText: disposeError ? `${reason}; dispose failed: ${disposeError}` : reason });
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  async alarm(): Promise<void> {
    const rec = this.#record();
    if (!rec || rec.endTime || this.live.size > 0) return;
    const due = rec.lastActive + rec.keepAliveMs;
    if (Date.now() >= due) await this.close("idle for the session's keep-alive");
    else await this.ctx.storage.setAlarm(due);
  }

  /** A WebSocket to the session's browser, scoped to its context. */
  override async fetch(request: Request): Promise<Response> {
    const state: BrowserSessionRequest["Service"] = { connect: () => this.#connect() };
    const response = await handler(request, Context.make(BrowserSessionRequest, state));
    return state.upgrade ?? response;
  }

  async #connect(): Promise<Response> {
    const rec = this.#record();
    if (!rec) return new Response("browser_session_not_found", { status: 404 });
    if (rec.endTime) return new Response(`browser_session_closed: ${rec.closeReasonText ?? "closed"}`, { status: 410 });
    let upstream: CdpSocket;
    try {
      upstream = await openWorkersCdpSocket(await this.endpoint());
    } catch (err) {
      return new Response(`browser_cdp_connect_failed: ${err instanceof Error ? err.message : String(err)}`, { status: 502 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    server.accept();
    const proxy = new ScopedCdpProxy(
      rec.browserContextId,
      (d) => upstream.send(d),
      (d) => {
        try {
          server.send(d);
        } catch {
          // the client went away; its close handler drops the connection
        }
      },
    );
    let done = false;
    const drop = () => {
      if (done) return;
      done = true;
      this.live.delete(drop);
      upstream.close();
      try {
        server.close(1000, "session connection closed");
      } catch {
        // already closed
      }
      if (this.live.size === 0) void this.idle();
    };
    this.live.add(drop);
    server.addEventListener("message", (ev) => proxy.fromClient(dataText((ev as MessageEvent).data)));
    server.addEventListener("close", drop);
    server.addEventListener("error", drop);
    upstream.onMessage((d) => proxy.fromUpstream(d));
    upstream.onClose(drop);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The last connection closed: the keep-alive starts now. */
  private async idle(): Promise<void> {
    const rec = this.#record();
    if (!rec || rec.endTime) return;
    const now = Date.now();
    this.#save({ ...rec, lastActive: now });
    await this.ctx.storage.setAlarm(now + rec.keepAliveMs);
  }
}

function info(rec: SessionRecord): ShimSessionInfo {
  return {
    sessionId: rec.sessionId,
    startTime: rec.startTime,
    ...(rec.endTime ? { endTime: rec.endTime } : {}),
    ...(rec.closeReasonText ? { closeReasonText: rec.closeReasonText } : {}),
  };
}
