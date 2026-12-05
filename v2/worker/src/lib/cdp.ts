/**
 * Browser Run Quick Actions over the Chrome DevTools Protocol, for a browser camelRun does not run itself: a tenant's
 * own (Browserbase, Steel, Browserless, a Chrome container) and the self-host `BROWSER` shim (`v2/self-host/`), which
 * also drives a local Kitesurf container over CDP.
 *
 * `cdpQuickAction` takes the same action names and payload as `env.BROWSER.quickAction` and answers the way Browser
 * Run does (a JSON body `{success, result, meta}`, or the image bytes for `screenshot`; failures as
 * `{success: false, errors: [{code, message}]}`), so `browser.ts` reads both alike. `X-Browser-Ms-Used` is the wall
 * time the browser was held.
 *
 * One action is one browser session: connect, open a target, navigate, act, close. No dependency: a small CDP client
 * over a WebSocket (on Workers, `fetch` with `Upgrade: websocket`, which can carry the endpoint's auth headers).
 * Things this cannot do (an accessibility tree scoped by `root`, the HTTP status of the page) answer with a specific
 * error or are left out, never approximated.
 */

export type QuickActionName = "markdown" | "screenshot" | "snapshot" | "scrape" | "links" | "content" | "accessibilityTree";

export interface CdpEndpoint {
  /** `ws://`, `wss://`, `http://` or `https://` URL of the browser's DevTools WebSocket (e.g. `/devtools/browser`). */
  url: string;
  headers?: Record<string, string>;
}

export interface CdpSocket {
  send(data: string): void;
  close(): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: (reason: string) => void): void;
}

export type CdpSocketOpener = (endpoint: CdpEndpoint, signal?: AbortSignal) => Promise<CdpSocket>;

export interface CdpQuickActionOptions {
  signal?: AbortSignal;
  /** How to open the socket (tests); defaults to `openWorkersCdpSocket`. */
  openSocket?: CdpSocketOpener;
  /**
   * Run the action in a new browser context (`Target.createBrowserContext`), disposed afterwards: for a browser shared
   * by several callers (the self-host shim's Chromium), so one action never sees another's cookies or storage.
   */
  isolatedContext?: boolean;
}

export const CDP_LIMITS = {
  defaultNavigationTimeoutMs: 30_000,
  /** Time for the action itself after the page loaded. */
  actionTimeoutMs: 30_000,
  maxScrapeResults: 200,
  maxScrapeHtml: 10_000,
  maxAxNodes: 5_000,
  maxAxDepth: 64,
};

class CdpFailure extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const decoder = new TextDecoder();
const dataText = (data: unknown): string =>
  typeof data === "string" ? data : data instanceof ArrayBuffer ? decoder.decode(data) : ArrayBuffer.isView(data) ? decoder.decode(data) : String(data);

/** Adapts a WebSocket (Workers' or the standard one) to `CdpSocket`. */
export function adaptWebSocket(ws: WebSocket): CdpSocket {
  return {
    send: (d) => ws.send(d),
    close: () => {
      try {
        ws.close(1000, "done");
      } catch {
        // already closed
      }
    },
    onMessage: (cb) => ws.addEventListener("message", (ev) => cb(dataText((ev as MessageEvent).data))),
    onClose: (cb) => {
      ws.addEventListener("close", (ev) => cb(`closed (${(ev as CloseEvent).code})`));
      ws.addEventListener("error", () => cb("socket error"));
    },
  };
}

/** Opens the DevTools WebSocket from a Worker: `fetch` with `Upgrade: websocket` and the endpoint's headers, no redirects. */
export const openWorkersCdpSocket: CdpSocketOpener = async (endpoint, signal) => {
  const httpUrl = endpoint.url.replace(/^ws(s?):\/\//i, "http$1://");
  let res: Response;
  try {
    res = await fetch(httpUrl, { headers: { Upgrade: "websocket", ...(endpoint.headers ?? {}) }, redirect: "manual", signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new CdpFailure("browser_cdp_connect_failed", `could not reach the CDP endpoint (${err instanceof Error ? err.message : String(err)})`);
  }
  const ws = (res as Response & { webSocket?: WebSocket | null }).webSocket;
  if (!ws) {
    await res.body?.cancel().catch(() => {});
    throw new CdpFailure("browser_cdp_connect_failed", `the CDP endpoint answered HTTP ${res.status} instead of a WebSocket`);
  }
  (ws as WebSocket & { accept(): void }).accept();
  return adaptWebSocket(ws);
};

export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** A CDP failure with the browser's own error code (-32601: the engine has no such method). */
export class CdpCommandError extends Error {
  readonly method: string;
  readonly cdpCode: number | undefined;
  constructor(method: string, message: string, cdpCode?: number) {
    super(message);
    this.name = "CdpCommandError";
    this.method = method;
    this.cdpCode = cdpCode;
  }
  /** The engine does not implement the method (or the domain). */
  get unsupported(): boolean {
    return this.cdpCode === -32601 || /wasn't found|not found|not supported|unknown method/i.test(this.message);
  }
}

export class CdpClosedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`the browser connection closed: ${reason}`);
    this.name = "CdpClosedError";
    this.reason = reason;
  }
}

export class CdpTimeoutError extends Error {
  readonly method: string;
  constructor(method: string, ms: number) {
    super(`${method} did not answer within ${ms} ms`);
    this.name = "CdpTimeoutError";
    this.method = method;
  }
}

export interface CdpConnectionOptions {
  signal?: AbortSignal;
}

export interface CdpSendOptions {
  sessionId?: string;
  timeoutMs?: number;
  deadline?: number;
}

interface PendingCommand {
  method: string;
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  cleanup: () => void;
}

/**
 * A Chrome DevTools Protocol JSON-RPC connection over a `CdpSocket`: per-command timeouts/deadlines,
 * optional caller `AbortSignal`, multiplexed event listeners, and explicit close notification.
 */
export class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Set<(e: CdpEvent) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private closedReason: string | null = null;
  /** When the last command was sent (for keep-alive pings). */
  lastSentAt = Date.now();

  private readonly socket: CdpSocket;
  private readonly signal: AbortSignal | undefined;

  constructor(socket: CdpSocket, opts: CdpConnectionOptions = {}) {
    this.socket = socket;
    this.signal = opts.signal;
    socket.onMessage((raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string; code?: number }; sessionId?: string };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        p.cleanup();
        if (msg.error) p.reject(new CdpCommandError(p.method, `${p.method}: ${msg.error.message ?? "error"}`, msg.error.code));
        else p.resolve(msg.result ?? {});
        return;
      }
      if (typeof msg.method === "string") {
        const ev: CdpEvent = { method: msg.method, params: msg.params ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) };
        for (const l of [...this.listeners]) {
          try {
            l(ev);
          } catch {
            // a listener's failure is its own
          }
        }
      }
    });
    socket.onClose((reason) => this.markClosed(reason));
  }

  get closed(): boolean {
    return this.closedReason !== null;
  }

  get closeReason(): string | null {
    return this.closedReason;
  }

  private resolveTimeoutMs(opts: { timeoutMs?: number; deadline?: number }): number {
    return opts.deadline !== undefined ? Math.max(0, opts.deadline - Date.now()) : (opts.timeoutMs ?? 30_000);
  }

  private abortError(): Error {
    return this.signal?.reason instanceof Error ? this.signal.reason : new Error(String(this.signal?.reason ?? "aborted"));
  }

  private markClosed(reason: string): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    const err = new CdpClosedError(reason);
    for (const p of this.pending.values()) {
      p.cleanup();
      p.reject(err);
    }
    this.pending.clear();
    for (const l of [...this.closeListeners]) l(reason);
  }

  send(method: string, params: Record<string, unknown> = {}, opts: CdpSendOptions = {}): Promise<Record<string, unknown>> {
    if (this.closedReason) return Promise.reject(new CdpClosedError(this.closedReason));
    if (this.signal?.aborted) return Promise.reject(this.signal.reason ?? new Error("aborted"));
    const id = this.nextId++;
    const timeoutMs = this.resolveTimeoutMs(opts);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(this.signal?.reason ?? this.abortError());
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(new CdpTimeoutError(method, timeoutMs));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.signal?.removeEventListener("abort", onAbort);
      };
      this.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { method, resolve, reject, cleanup });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) }));
        this.lastSentAt = Date.now();
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(listener: (e: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Resolves with the first event `match` accepts, or rejects after `timeoutOrOpts` (or when closed/aborted). */
  waitFor(match: (e: CdpEvent) => boolean, timeoutOrOpts: number | { timeoutMs?: number; deadline?: number }, what: string): Promise<CdpEvent> {
    if (this.closedReason) return Promise.reject(new CdpClosedError(this.closedReason));
    if (this.signal?.aborted) return Promise.reject(this.signal.reason ?? new Error("aborted"));
    const timeoutMs = typeof timeoutOrOpts === "number" ? timeoutOrOpts : this.resolveTimeoutMs(timeoutOrOpts);
    return new Promise((resolve, reject) => {
      const off = this.on((e) => {
        if (!match(e)) return;
        cleanup();
        resolve(e);
      });
      const offClose = this.onClose((reason) => {
        cleanup();
        reject(new CdpClosedError(reason));
      });
      const onAbort = () => {
        cleanup();
        reject(this.signal?.reason ?? this.abortError());
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new CdpTimeoutError(what, timeoutMs));
      }, timeoutMs);
      const cleanup = () => {
        off();
        offClose();
        clearTimeout(timer);
        this.signal?.removeEventListener("abort", onAbort);
      };
      this.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // already closed
    }
    this.markClosed("closed by camelRun");
  }
}

interface Payload {
  url?: unknown;
  gotoOptions?: { waitUntil?: unknown; timeout?: unknown };
  waitForSelector?: { selector?: unknown; timeout?: unknown };
  viewport?: { width?: unknown; height?: unknown };
  formats?: unknown;
  screenshotOptions?: { type?: unknown; fullPage?: unknown; quality?: unknown };
  selector?: unknown;
  elements?: Array<{ selector?: unknown }>;
  visibleLinksOnly?: unknown;
  excludeExternalLinks?: unknown;
  root?: unknown;
  interestingOnly?: unknown;
}

const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** The page scripts, exported for tests (each must at least compile). */
export const CDP_PAGE_SCRIPTS = {
  markdown: () => MARKDOWN_JS,
  links: (visibleOnly: boolean, excludeExternal: boolean) => linksJs(visibleOnly, excludeExternal),
  scrape: (selectors: string[]) => scrapeJs(selectors),
  rect: (selector: string) => rectJs(selector),
};

/** In-page: the document as Markdown (headings, paragraphs, links, emphasis, lists, code, quotes, tables, images). */
const MARKDOWN_JS = String.raw`(() => {
  const skip = new Set(["SCRIPT","STYLE","NOSCRIPT","TEMPLATE","SVG","CANVAS","IFRAME","HEAD","OBJECT"]);
  const blocks = new Set(["P","DIV","SECTION","ARTICLE","MAIN","HEADER","FOOTER","NAV","ASIDE","H1","H2","H3","H4","H5","H6","UL","OL","LI","PRE","BLOCKQUOTE","TABLE","HR","FORM","FIGURE","DL","DT","DD","BODY","HTML"]);
  const clean = (s) => s.replace(/[ \t\r\n]+/g, " ");
  const inline = (n) => {
    if (n.nodeType === 3) return clean(n.textContent || "");
    if (n.nodeType !== 1 || skip.has(n.tagName)) return "";
    const t = n.tagName, inner = Array.from(n.childNodes).map(inline).join("");
    if (t === "A") { const h = n.href || ""; const x = inner.trim(); return x && /^https?:/.test(h) ? "[" + x + "](" + h + ")" : inner; }
    if (t === "STRONG" || t === "B") return inner.trim() ? "**" + inner.trim() + "**" : "";
    if (t === "EM" || t === "I") return inner.trim() ? "_" + inner.trim() + "_" : "";
    if (t === "CODE") return inner ? "\x60" + inner + "\x60" : "";
    if (t === "IMG") { const a = n.getAttribute("alt"); return a ? "![" + a + "](" + (n.src || "") + ")" : ""; }
    if (t === "BR") return "\n";
    return inner;
  };
  const out = [];
  const emit = (s) => { const x = s.replace(/ *\n */g, "\n").trim(); if (x) out.push(x); };
  const walk = (n, prefix) => {
    let buf = "";
    const flush = () => { if (buf.trim()) emit(prefix + buf.trim()); buf = ""; };
    for (const c of Array.from(n.childNodes)) {
      if (c.nodeType === 1 && skip.has(c.tagName)) continue;
      if (c.nodeType !== 1 || !blocks.has(c.tagName)) { buf += inline(c); continue; }
      flush();
      const t = c.tagName;
      if (/^H[1-6]$/.test(t)) emit("#".repeat(Number(t[1])) + " " + inline(c).trim());
      else if (t === "PRE") emit("\x60\x60\x60\n" + (c.textContent || "").replace(/\n+$/, "") + "\n\x60\x60\x60");
      else if (t === "HR") emit("---");
      else if (t === "UL" || t === "OL") {
        let i = 1;
        for (const li of Array.from(c.children)) if (li.tagName === "LI") emit((t === "OL" ? (i++) + ". " : "- ") + inline(li).trim());
      } else if (t === "BLOCKQUOTE") emit("> " + inline(c).trim());
      else if (t === "TABLE") {
        const rows = Array.from(c.querySelectorAll("tr")).map((r) => Array.from(r.children).map((d) => inline(d).trim().replace(/\|/g, "\\|")));
        if (rows.length) {
          const w = Math.max(...rows.map((r) => r.length));
          const line = (r) => "| " + Array.from({ length: w }, (_, k) => r[k] || "").join(" | ") + " |";
          emit([line(rows[0]), "| " + Array(w).fill("---").join(" | ") + " |", ...rows.slice(1).map(line)].join("\n"));
        }
      } else walk(c, prefix);
    }
    flush();
  };
  walk(document.body || document.documentElement, "");
  return out.join("\n\n");
})()`;

const linksJs = (visibleOnly: boolean, excludeExternal: boolean) => `(() => {
  const seen = new Set(), out = [];
  for (const a of Array.from(document.querySelectorAll("a[href]"))) {
    const h = a.href;
    if (!/^https?:/i.test(h) || seen.has(h)) continue;
    if (${visibleOnly} && !(a.getClientRects && a.getClientRects().length)) continue;
    if (${excludeExternal} && new URL(h).host !== location.host) continue;
    seen.add(h); out.push(h);
  }
  return out;
})()`;

const scrapeJs = (selectors: string[]) => `(() => ${JSON.stringify(selectors)}.map((selector) => ({
  selector,
  results: Array.from(document.querySelectorAll(selector)).slice(0, ${CDP_LIMITS.maxScrapeResults}).map((el) => {
    const r = el.getBoundingClientRect();
    return {
      text: (el.textContent || "").trim(),
      html: (el.innerHTML || "").slice(0, ${CDP_LIMITS.maxScrapeHtml}),
      attributes: Array.from(el.attributes).map((a) => ({ name: a.name, value: a.value })),
      height: r.height, width: r.width, top: r.top, left: r.left,
    };
  }),
})))()`;

const rectJs = (selector: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  el.scrollIntoView && el.scrollIntoView();
  const r = el.getBoundingClientRect();
  return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
})()`;

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  description?: { value?: unknown };
  childIds?: string[];
  parentId?: string;
}

interface SerializedAx {
  role: string;
  name: string;
  value?: string | number;
  description?: string;
  children?: SerializedAx[];
}

/** `Accessibility.getFullAXTree` nodes as Browser Run's tree (`{role, name, children}`), pruned when `interestingOnly`. */
export function serializeAxTree(nodes: AxNode[], interestingOnly: boolean): SerializedAx | null {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId));
  if (!root) return null;
  let count = 0;
  const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
  const boring = (n: AxNode) => n.ignored === true || ["none", "generic", "InlineTextBox", "LineBreak"].includes(str(n.role?.value)) && !str(n.name?.value);
  const visit = (n: AxNode, depth: number): SerializedAx[] => {
    if (count >= CDP_LIMITS.maxAxNodes || depth > CDP_LIMITS.maxAxDepth) return [];
    const children = (n.childIds ?? []).flatMap((id) => {
      const c = byId.get(id);
      return c ? visit(c, depth + 1) : [];
    });
    if (interestingOnly && boring(n) && n !== root) return children;
    count++;
    const out: SerializedAx = { role: str(n.role?.value) || "generic", name: str(n.name?.value) };
    const value = n.value?.value;
    if (typeof value === "string" || typeof value === "number") out.value = value;
    const description = str(n.description?.value);
    if (description) out.description = description;
    if (children.length) out.children = children;
    return [out];
  };
  return visit(root, 0)[0] ?? null;
}

function errorResponse(code: string, message: string, status: number, msUsed?: number): Response {
  return new Response(JSON.stringify({ success: false, errors: [{ code, message }] }), {
    status,
    headers: { "content-type": "application/json", ...(msUsed !== undefined ? { "x-browser-ms-used": String(msUsed) } : {}) },
  });
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Runs one Quick Action over CDP and answers as Browser Run would. Rethrows the caller's abort; everything else is a Response. */
export async function cdpQuickAction(
  endpoint: CdpEndpoint,
  action: QuickActionName,
  payload: Record<string, unknown>,
  opts: CdpQuickActionOptions = {},
): Promise<Response> {
  const started = Date.now();
  const p = payload as Payload;
  const url = typeof p.url === "string" ? p.url : "";
  if (!/^https?:\/\//i.test(url)) return errorResponse("invalid_request", "a Quick Action needs an http(s) url", 400);
  if (action === "accessibilityTree" && typeof p.root === "string" && p.root) {
    return errorResponse("browser_cdp_unsupported", "an accessibility tree scoped by `root` is not supported over CDP; leave `root` out", 400);
  }
  const navTimeout = Math.min(Math.max(num(p.gotoOptions?.timeout, CDP_LIMITS.defaultNavigationTimeoutMs), 1_000), 120_000);
  const navDeadline = started + navTimeout;
  const deadline = navDeadline + CDP_LIMITS.actionTimeoutMs;
  let socket: CdpSocket | undefined;
  let targetId: string | undefined;
  let browserContextId: string | undefined;
  let cdp: CdpConnection | undefined;
  try {
    socket = await (opts.openSocket ?? openWorkersCdpSocket)(endpoint, opts.signal);
    cdp = new CdpConnection(socket, { signal: opts.signal });
    const client = cdp;
    if (opts.isolatedContext) {
      const context = await client.send("Target.createBrowserContext", { disposeOnDetach: true }, { deadline });
      browserContextId = String(context.browserContextId ?? "");
      if (!browserContextId) throw new CdpFailure("browser_cdp_failed", "the browser created no browser context");
    }
    const created = await client.send("Target.createTarget", { url: "about:blank", ...(browserContextId ? { browserContextId } : {}) }, { deadline });
    targetId = String(created.targetId ?? "");
    const attached = await client.send("Target.attachToTarget", { targetId, flatten: true }, { deadline });
    const sessionId = String(attached.sessionId ?? "");
    const s = (method: string, params: Record<string, unknown> = {}, until = deadline) => client.send(method, params, { sessionId, deadline: until });
    const evaluate = async (expression: string): Promise<unknown> => {
      const r = await s("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new CdpFailure("browser_cdp_failed", "the page script the action needs threw an exception");
      return (r.result as { value?: unknown } | undefined)?.value;
    };

    await s("Page.enable");
    const vw = num(p.viewport?.width, 0);
    const vh = num(p.viewport?.height, 0);
    if (vw > 0 && vh > 0) await s("Emulation.setDeviceMetricsOverride", { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
    const waitUntil = typeof p.gotoOptions?.waitUntil === "string" ? p.gotoOptions.waitUntil : "load";
    if (waitUntil === "networkidle0" || waitUntil === "networkidle2") await s("Page.setLifecycleEventsEnabled", { enabled: true });
    const lifecycle = waitUntil === "networkidle0" ? "networkIdle" : "networkAlmostIdle";
    const loaded = client.waitFor(
      (m) =>
        m.sessionId === sessionId &&
        (waitUntil === "domcontentloaded"
          ? m.method === "Page.domContentEventFired"
          : waitUntil === "networkidle0" || waitUntil === "networkidle2"
            ? m.method === "Page.lifecycleEvent" && m.params?.name === lifecycle
            : m.method === "Page.loadEventFired"),
      { deadline: navDeadline },
      `navigation (${waitUntil})`,
    );
    loaded.catch(() => {});
    const nav = await s("Page.navigate", { url }, navDeadline);
    if (typeof nav.errorText === "string" && nav.errorText) throw new CdpFailure("browser_navigation_failed", `navigation failed: ${nav.errorText}`);
    await loaded;

    const waitSelector = typeof p.waitForSelector?.selector === "string" ? p.waitForSelector.selector : "";
    if (waitSelector) {
      const until = Math.min(deadline, Date.now() + num(p.waitForSelector?.timeout, 30_000));
      while (!(await evaluate(`!!document.querySelector(${JSON.stringify(waitSelector)})`))) {
        if (Date.now() >= until) throw new CdpFailure("browser_timeout", `waitForSelector '${waitSelector}' did not match in time`, 504);
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const metaRaw = (await evaluate("({ finalUrl: location.href, title: document.title })")) as { finalUrl?: unknown; title?: unknown } | undefined;
    const meta: Record<string, unknown> = {};
    if (typeof metaRaw?.finalUrl === "string") meta.finalUrl = metaRaw.finalUrl;
    if (typeof metaRaw?.title === "string") meta.title = metaRaw.title;

    const screenshot = async (): Promise<{ data: string; type: string }> => {
      const so = p.screenshotOptions ?? {};
      const type = so.type === "jpeg" || so.type === "webp" ? so.type : "png";
      const params: Record<string, unknown> = { format: type };
      if (type !== "png" && typeof so.quality === "number") params.quality = so.quality;
      const selector = action === "screenshot" && typeof p.selector === "string" ? p.selector : "";
      if (selector) {
        const rect = (await evaluate(rectJs(selector))) as { x: number; y: number; width: number; height: number } | null;
        if (!rect || !(rect.width > 0 && rect.height > 0)) throw new CdpFailure("browser_selector_not_found", `no visible element matches '${selector}'`, 400);
        params.clip = { ...rect, scale: 1 };
        params.captureBeyondViewport = true;
      } else if (so.fullPage === true) {
        const metrics = await s("Page.getLayoutMetrics");
        const size = (metrics.cssContentSize ?? metrics.contentSize) as { width?: number; height?: number } | undefined;
        if (size?.width && size.height) params.clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 };
        params.captureBeyondViewport = true;
      }
      const shot = await s("Page.captureScreenshot", params);
      if (typeof shot.data !== "string") throw new CdpFailure("browser_cdp_failed", "the browser returned no screenshot");
      return { data: shot.data, type };
    };
    const axTree = async () => {
      const tree = await s("Accessibility.getFullAXTree");
      return serializeAxTree((tree.nodes as AxNode[] | undefined) ?? [], p.interestingOnly !== false);
    };

    let result: unknown;
    if (action === "screenshot") {
      const shot = await screenshot();
      return new Response(base64ToBytes(shot.data), {
        headers: {
          "content-type": `image/${shot.type}`,
          "x-browser-ms-used": String(Date.now() - started),
          ...(typeof meta.finalUrl === "string" ? { "x-browser-final-url": meta.finalUrl } : {}),
        },
      });
    } else if (action === "markdown") result = await evaluate(MARKDOWN_JS);
    else if (action === "content") result = await evaluate("document.documentElement.outerHTML");
    else if (action === "links") result = await evaluate(linksJs(p.visibleLinksOnly === true, p.excludeExternalLinks === true));
    else if (action === "scrape") {
      const selectors = (p.elements ?? []).map((e) => (typeof e?.selector === "string" ? e.selector : "")).filter(Boolean);
      result = await evaluate(scrapeJs(selectors));
    } else if (action === "accessibilityTree") result = { accessibilityTree: await axTree() };
    else {
      const formats = Array.isArray(p.formats) ? p.formats : [];
      const out: Record<string, unknown> = {};
      if (formats.includes("markdown")) out.markdown = await evaluate(MARKDOWN_JS);
      if (formats.includes("content")) out.content = await evaluate("document.documentElement.outerHTML");
      if (formats.includes("accessibilityTree")) out.accessibilityTree = await axTree();
      if (formats.includes("screenshot")) out.screenshot = (await screenshot()).data;
      result = out;
    }
    return new Response(JSON.stringify({ success: true, result, meta }), {
      headers: { "content-type": "application/json", "x-browser-ms-used": String(Date.now() - started) },
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    const msUsed = socket ? Date.now() - started : undefined;
    if (err instanceof CdpFailure) return errorResponse(err.code, err.message, err.status, msUsed);
    if (err instanceof CdpCommandError) return errorResponse("browser_cdp_failed", `the browser refused a command: ${err.message.slice(err.method.length + 2)}`, 502, msUsed);
    if (err instanceof CdpClosedError) return errorResponse("browser_cdp_closed", `the CDP connection closed: ${err.reason}`, 502, msUsed);
    if (err instanceof CdpTimeoutError) return errorResponse("browser_timeout", `${err.method} did not finish in time`, 504, msUsed);
    throw err;
  } finally {
    if (cdp && browserContextId) await cdp.send("Target.disposeBrowserContext", { browserContextId }, { deadline: Date.now() + 2_000 }).catch(() => {});
    else if (cdp && targetId) await cdp.send("Target.closeTarget", { targetId }, { deadline: Date.now() + 2_000 }).catch(() => {});
    if (cdp) cdp.close();
    else socket?.close();
  }
}
