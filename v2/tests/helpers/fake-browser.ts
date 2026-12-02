/**
 * A stateful stub browser for session tests: answers the CDP commands `worker/src/browser-session/manager.ts` sends,
 * with tabs, documents, element refs, form values, cookies, dialogs, request interception and history, over an
 * in-process `CdpSocket` (unit tests) or a WebSocket server (workerd tests, `serveFakeBrowser`).
 *
 * Page helper calls (`Runtime.evaluate` of `/*camelrun:<op>*\/...`) are answered by operation, from a small page model:
 * each page is a title, text, and a list of elements; interactive elements get refs the way the real helper numbers
 * them (continuing after the session's floor in each new document).
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { Duplex } from "node:stream";
import type { CdpSocket } from "../../worker/src/lib/cdp.ts";
import { FAKE_CDP_PNG_BASE64 } from "./fake-cdp.ts";

export interface FakeElement {
  role: string;
  name: string;
  /** Interactive (gets a ref). */
  ref?: boolean;
  type?: "text" | "password" | "checkbox" | "file" | "select";
  value?: string;
  options?: string[];
  /** What a click does: navigate to a URL, open a dialog, toggle, or submit the form to a URL. */
  onClick?: { navigate?: string; dialog?: { type: string; message: string }; submit?: string };
  covered?: boolean;
  href?: string;
}

export interface FakePage {
  title: string;
  text?: string;
  elements: FakeElement[];
  console?: string[];
  /** A document request to this page redirects here (followed by the browser). */
  redirect?: string;
}

interface Doc {
  url: string;
  page: FakePage;
  values: Map<number, string>;
  checked: Map<number, boolean>;
  files: Map<number, string[]>;
  refs: Map<string, number> | null;
  n: number;
  focused: number | null;
  storage: Record<string, string>;
  generation: number;
}

interface Tab {
  targetId: string;
  /** The browser context the tab is in (`DEFAULT_CONTEXT` unless created in another). */
  browserContextId: string;
  doc: Doc;
  history: string[];
  index: number;
}

export interface FakeBrowserOptions {
  pages: Record<string, FakePage>;
  /** A new connection sees the same tabs (Chromium on Browser Run) or a fresh browser (Kitesurf). */
  persistent?: boolean;
  /** Methods answered with -32601 (as an engine without them). */
  unsupported?: string[];
}

/** The default browser context's id: tabs opened without a `browserContextId`. */
export const DEFAULT_CONTEXT = "CTX-DEFAULT";

export class FakeBrowser {
  /** Contexts made by `Target.createBrowserContext` and not disposed; `disposedContexts` in order of disposal. */
  readonly contexts = new Set<string>();
  readonly disposedContexts: string[] = [];
  readonly commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string; conn: number }> = [];
  readonly continued: Array<{ url: string; headers: Record<string, string> | null }> = [];
  readonly failed: string[] = [];
  readonly downloadsServed: string[] = [];
  cookies: Array<Record<string, unknown>> = [];
  tabs = new Map<string, Tab>();
  connections = 0;
  openConnections = 0;
  dialog: { sid: string; type: string; message: string } | null = null;
  private seq = 0;
  private generation = 0;
  private sessions = new Map<string, string>();
  private fetchPatterns = new Map<string, Array<Record<string, unknown>>>();
  private scripts = new Map<string, string>();
  private blockedEvaluates: Array<() => void> = [];
  emulation = new Map<string, Record<string, unknown>>();

  readonly opts: FakeBrowserOptions;
  constructor(opts: FakeBrowserOptions) {
    this.opts = opts;
  }

  page(url: string): FakePage {
    const clean = url.split("#")[0]!;
    return this.opts.pages[clean] ?? (url === "about:blank" ? { title: "", elements: [] } : { title: "Not found", text: `No page at ${url}`, elements: [] });
  }

  private newDoc(url: string, storage: Record<string, string> = {}): Doc {
    return { url, page: this.page(url), values: new Map(), checked: new Map(), files: new Map(), refs: null, n: 0, focused: null, storage, generation: ++this.generation };
  }

  newTab(url = "about:blank", browserContextId = DEFAULT_CONTEXT): Tab {
    const targetId = `T${++this.seq}`;
    const tab: Tab = { targetId, browserContextId, doc: this.newDoc(url), history: [url], index: 0 };
    this.tabs.set(targetId, tab);
    return tab;
  }

  /** A CdpSocket to this browser (one connection). */
  socket(): CdpSocket {
    const conn = ++this.connections;
    this.openConnections++;
    if (!this.opts.persistent || this.tabs.size === 0) {
      if (!this.opts.persistent) {
        this.tabs.clear();
        this.cookies = [];
      }
      if (this.tabs.size === 0) this.newTab();
    }
    let onMessage: (d: string) => void = () => {};
    let onClose: (r: string) => void = () => {};
    let closed = false;
    const emit = (msg: Record<string, unknown>) => {
      if (!closed) queueMicrotask(() => onMessage(JSON.stringify(msg)));
    };
    const sock: CdpSocket = {
      send: (data) => {
        if (closed) throw new Error("socket closed");
        const msg = JSON.parse(data) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
        this.commands.push({ method: msg.method, params: msg.params ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), conn });
        void this.handle(msg, emit).then(
          (result) => emit({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }),
          (err: Error & { cdpCode?: number }) => emit({ id: msg.id, error: { code: err.cdpCode ?? -32000, message: err.message } }),
        );
      },
      close: () => {
        if (closed) return;
        closed = true;
        this.openConnections--;
        for (const [sid] of this.sessions) this.fetchPatterns.delete(sid);
        queueMicrotask(() => onClose("closed (1000)"));
      },
      onMessage: (cb) => {
        onMessage = cb;
      },
      onClose: (cb) => {
        onClose = cb;
      },
    };
    this.dropConnection = () => {
      if (closed) return;
      closed = true;
      this.openConnections--;
      onClose("closed (1006)");
    };
    return sock;
  }

  /** Simulates the browser dropping the latest connection (an eviction, a network blip). */
  dropConnection: () => void = () => {};

  private targetInfo(t: Tab): Record<string, unknown> {
    return { targetId: t.targetId, type: "page", url: t.doc.url, title: t.doc.page.title, attached: false, browserContextId: t.browserContextId };
  }

  private tabOf(sid?: string): Tab {
    const targetId = sid ? this.sessions.get(sid) : undefined;
    const tab = targetId ? this.tabs.get(targetId) : undefined;
    if (!tab) throw Object.assign(new Error("No session with given id"), { cdpCode: -32001 });
    return tab;
  }

  private interactive(doc: Doc): number[] {
    return doc.page.elements.map((e, i) => (e.ref ? i : -1)).filter((i) => i >= 0);
  }

  private ensureRefs(doc: Doc, floor: number): Map<string, number> {
    if (!doc.refs) {
      doc.refs = new Map();
      doc.n = floor;
    }
    for (const i of this.interactive(doc)) {
      if (![...doc.refs.values()].includes(i)) doc.refs.set(`e${++doc.n}`, i);
    }
    return doc.refs;
  }

  private elementOf(doc: Doc, ref: unknown): number | null {
    const i = doc.refs?.get(String(ref));
    return i === undefined ? null : i;
  }

  private line(doc: Doc, i: number): string {
    const e = doc.page.elements[i]!;
    const ref = [...(doc.refs?.entries() ?? [])].find(([, v]) => v === i)?.[0];
    const props: string[] = [];
    if (e.type === "checkbox" && (doc.checked.get(i) ?? false)) props.push("checked");
    if (ref) props.push(`ref=${ref}`);
    let l = `- ${e.role}${e.name ? ` ${JSON.stringify(e.name)}` : ""}${props.length ? ` [${props.join("] [")}]` : ""}`;
    const v = e.type === "password" ? (doc.values.get(i) ? "••••" : "") : (doc.values.get(i) ?? e.value ?? "");
    if (v) l += `: ${JSON.stringify(v)}`;
    return l;
  }

  private async navigate(tab: Tab, url: string, emit: (m: Record<string, unknown>) => void, sid: string, push = true): Promise<{ errorText?: string }> {
    let target = url;
    for (let hop = 0; hop < 3; hop++) {
      const paused = await this.intercept(sid, target, "Document", emit, hop > 0 ? { "x-carried": "yes" } : {});
      if (paused === "failed") return { errorText: "net::ERR_BLOCKED_BY_CLIENT" };
      const redirect = this.page(target).redirect;
      if (!redirect) break;
      target = redirect;
    }
    const origin = (() => {
      try {
        return new URL(target).origin;
      } catch {
        return "";
      }
    })();
    const storage = tab.doc.url.startsWith(origin) && origin ? tab.doc.storage : {};
    tab.doc = this.newDoc(target, storage);
    if (push) {
      tab.history = [...tab.history.slice(0, tab.index + 1), target];
      tab.index = tab.history.length - 1;
    }
    const rid = `R${++this.seq}`;
    emit({ method: "Network.requestWillBeSent", params: { requestId: rid, loaderId: rid, frameId: rid, type: "Document", request: { url: target, method: "GET", headers: { Authorization: "Bearer page-secret-token-123" } } }, sessionId: sid });
    emit({ method: "Network.responseReceived", params: { requestId: rid, response: { status: 200, mimeType: "text/html", headers: { "set-cookie": "s=1" } } }, sessionId: sid });
    emit({ method: "Network.loadingFinished", params: { requestId: rid, encodedDataLength: 1234 }, sessionId: sid });
    emit({ method: "Page.frameNavigated", params: { frame: { id: tab.targetId, url: target } }, sessionId: sid });
    for (const text of tab.doc.page.console ?? []) emit({ method: "Runtime.consoleAPICalled", params: { type: "log", args: [{ type: "string", value: text }] }, sessionId: sid });
    for (const [, src] of this.scripts) {
      const m = /"seedStorage", (\{.*\}), 0\);/.exec(src);
      if (m) {
        const items = (JSON.parse(m[1]!) as { items: Record<string, Record<string, string>> }).items[origin];
        if (items) for (const [k, v] of Object.entries(items)) if (tab.doc.storage[k] === undefined) tab.doc.storage[k] = v;
      }
    }
    setTimeout(() => emit({ method: "Page.loadEventFired", params: {}, sessionId: sid }), 5);
    return {};
  }

  /** Request interception: a paused request waits for continueRequest or failRequest. */
  private pendingFetch = new Map<string, (r: "continued" | "failed") => void>();
  private intercept(sid: string, url: string, type: string, emit: (m: Record<string, unknown>) => void, extraHeaders: Record<string, string>): Promise<"continued" | "failed" | "none"> {
    const patterns = this.fetchPatterns.get(sid);
    if (!patterns || !/^https?:/.test(url)) return Promise.resolve("none");
    if (!patterns.some((p) => p.resourceType === undefined || p.resourceType === type)) return Promise.resolve("none");
    const requestId = `F${++this.seq}`;
    return new Promise((resolve) => {
      this.pendingFetch.set(requestId, resolve);
      emit({ method: "Fetch.requestPaused", params: { requestId, request: { url, method: "GET", headers: { Accept: "text/html", ...extraHeaders } }, resourceType: type }, sessionId: sid });
      this.pendingUrls.set(requestId, url);
    });
  }
  private pendingUrls = new Map<string, string>();

  private async handle(msg: { method: string; params?: Record<string, unknown>; sessionId?: string }, emit: (m: Record<string, unknown>) => void): Promise<Record<string, unknown>> {
    const p = msg.params ?? {};
    const sid = msg.sessionId;
    if (this.opts.unsupported?.includes(msg.method)) throw Object.assign(new Error(`'${msg.method}' wasn't found`), { cdpCode: -32601 });
    switch (msg.method) {
      case "Browser.getVersion":
        return { product: "FakeBrowser/1" };
      case "Target.getTargets":
        return { targetInfos: [...this.tabs.values()].map((t) => this.targetInfo(t)) };
      case "Target.getTargetInfo": {
        const tab = this.tabs.get(String(p.targetId));
        if (!tab) throw new Error("No target with given id found");
        return { targetInfo: this.targetInfo(tab) };
      }
      case "Target.createBrowserContext": {
        const id = `CTX${++this.seq}`;
        this.contexts.add(id);
        return { browserContextId: id };
      }
      case "Target.disposeBrowserContext": {
        const id = String(p.browserContextId);
        if (!this.contexts.delete(id)) throw new Error("Failed to find context with id " + id);
        this.disposedContexts.push(id);
        for (const [targetId, tab] of this.tabs) if (tab.browserContextId === id) this.tabs.delete(targetId);
        return {};
      }
      case "Target.createTarget": {
        const ctx = typeof p.browserContextId === "string" ? p.browserContextId : DEFAULT_CONTEXT;
        if (ctx !== DEFAULT_CONTEXT && !this.contexts.has(ctx)) throw new Error("Failed to find browser context with id " + ctx);
        return { targetId: this.newTab(String(p.url ?? "about:blank"), ctx).targetId };
      }
      case "Target.attachToTarget": {
        const targetId = String(p.targetId);
        if (!this.tabs.has(targetId)) throw new Error("No target with given id found");
        const s = `S${++this.seq}`;
        this.sessions.set(s, targetId);
        return { sessionId: s };
      }
      case "Target.activateTarget":
        return {};
      case "Target.closeTarget":
        this.tabs.delete(String(p.targetId));
        return { success: true };
      case "Page.enable":
      case "Runtime.enable":
      case "Network.enable":
      case "Log.enable":
      case "Fetch.disable":
        if (msg.method === "Fetch.disable" && sid) this.fetchPatterns.delete(sid);
        return {};
      case "Emulation.setDeviceMetricsOverride":
      case "Emulation.setUserAgentOverride":
      case "Emulation.setEmulatedMedia":
        this.emulation.set(`${sid}:${msg.method}`, p);
        return {};
      case "Fetch.enable":
        if (sid) this.fetchPatterns.set(sid, (p.patterns as Array<Record<string, unknown>>) ?? []);
        return {};
      case "Fetch.continueRequest": {
        const r = this.pendingFetch.get(String(p.requestId));
        const url = this.pendingUrls.get(String(p.requestId)) ?? "";
        const headers = Array.isArray(p.headers) ? Object.fromEntries((p.headers as Array<{ name: string; value: string }>).map((h) => [h.name, h.value])) : null;
        this.continued.push({ url, headers });
        this.pendingFetch.delete(String(p.requestId));
        r?.("continued");
        return {};
      }
      case "Fetch.failRequest": {
        const r = this.pendingFetch.get(String(p.requestId));
        this.failed.push(this.pendingUrls.get(String(p.requestId)) ?? "");
        this.pendingFetch.delete(String(p.requestId));
        r?.("failed");
        return {};
      }
      case "Page.addScriptToEvaluateOnNewDocument": {
        const id = `script${++this.seq}`;
        this.scripts.set(id, String(p.source));
        return { identifier: id };
      }
      case "Page.removeScriptToEvaluateOnNewDocument":
        this.scripts.delete(String(p.identifier));
        return {};
      case "Page.navigate": {
        const tab = this.tabOf(sid);
        return { frameId: tab.targetId, ...(await this.navigate(tab, String(p.url), emit, sid!)) };
      }
      case "Page.reload": {
        const tab = this.tabOf(sid);
        await this.navigate(tab, tab.doc.url, emit, sid!, false);
        return {};
      }
      case "Page.getNavigationHistory": {
        const tab = this.tabOf(sid);
        return { currentIndex: tab.index, entries: tab.history.map((url, i) => ({ id: i + 1, url, title: "" })) };
      }
      case "Page.navigateToHistoryEntry": {
        const tab = this.tabOf(sid);
        tab.index = Number(p.entryId) - 1;
        await this.navigate(tab, tab.history[tab.index]!, emit, sid!, false);
        return {};
      }
      case "Page.getLayoutMetrics":
        return { cssContentSize: { width: 2, height: 1 } };
      case "Page.captureScreenshot":
        return { data: FAKE_CDP_PNG_BASE64 };
      case "Page.handleJavaScriptDialog": {
        if (!this.dialog) throw new Error("No dialog is showing");
        this.dialog = null;
        emit({ method: "Page.javascriptDialogClosed", params: { result: p.accept === true }, sessionId: sid });
        for (const release of this.blockedEvaluates.splice(0)) release();
        return {};
      }
      case "Network.setCookies":
        for (const c of (p.cookies as Array<Record<string, unknown>>) ?? []) this.setCookie(c);
        return {};
      case "Network.setCookie":
        this.setCookie(p);
        return { success: true };
      case "Network.getAllCookies":
        return { cookies: this.cookies };
      case "Network.deleteCookies": {
        const host = new URL(String(p.url)).hostname;
        this.cookies = this.cookies.filter((c) => !(c.name === p.name && String(c.domain).replace(/^\./, "") === host));
        return {};
      }
      case "Cloudflare.getLiveView":
        return { devtoolsFrontendUrl: "https://live.browser.run/ui/view?mode=tab&wss=fake&jwt=secret" };
      case "Cloudflare.handoff":
        return { handoffId: "h1" };
      case "Input.dispatchMouseEvent": {
        const tab = this.tabOf(sid);
        if (p.type === "mouseReleased") {
          const i = Math.round((Number(p.y) - 10) / 20);
          const e = tab.doc.page.elements[i];
          if (e?.type === "checkbox") tab.doc.checked.set(i, !(tab.doc.checked.get(i) ?? false));
          if (e?.onClick?.dialog) {
            this.dialog = { sid: sid!, ...e.onClick.dialog };
            emit({ method: "Page.javascriptDialogOpening", params: { type: e.onClick.dialog.type, message: e.onClick.dialog.message, url: tab.doc.url }, sessionId: sid });
          }
          if (e?.onClick?.navigate) await this.navigate(tab, e.onClick.navigate, emit, sid!);
          if (e?.onClick?.submit) {
            const name = [...tab.doc.values.values()][0] ?? "";
            const url = `${e.onClick.submit}?name=${encodeURIComponent(name)}`;
            this.opts.pages[url.split("#")[0]!] ??= { title: "Thanks", text: `Thanks ${name}`, elements: [{ role: "heading", name: `Thanks ${name}` }] };
            await this.navigate(tab, url, emit, sid!);
          }
          if (i >= 0 && e?.ref) tab.doc.focused = i;
        }
        return {};
      }
      case "Input.insertText": {
        const doc = this.tabOf(sid).doc;
        if (doc.focused !== null) doc.values.set(doc.focused, (doc.values.get(doc.focused) ?? "") + String(p.text));
        return {};
      }
      case "Input.dispatchKeyEvent": {
        const tab = this.tabOf(sid);
        const doc = tab.doc;
        if (p.type === "keyDown" && doc.focused !== null) {
          if (p.key === "Delete" || p.key === "Backspace") doc.values.set(doc.focused, "");
          else if (p.key === "Enter") {
            const submit = doc.page.elements.find((e) => e.onClick?.submit);
            if (submit) {
              const name = doc.values.get(doc.focused) ?? "";
              const url = `${submit.onClick!.submit}?name=${encodeURIComponent(name)}`;
              this.opts.pages[url] ??= { title: "Thanks", text: `Thanks ${name}`, elements: [{ role: "heading", name: `Thanks ${name}` }] };
              await this.navigate(tab, url, emit, sid!);
            }
          } else if (typeof p.text === "string") doc.values.set(doc.focused, (doc.values.get(doc.focused) ?? "") + p.text);
        }
        return {};
      }
      case "Runtime.callFunctionOn":
        return { result: { type: "string", value: `called ${String(p.functionDeclaration).slice(0, 30)}` } };
      case "Runtime.evaluate":
        return this.evaluate(String(p.expression), sid, p.returnByValue !== false);
      default:
        throw Object.assign(new Error(`'${msg.method}' wasn't found`), { cdpCode: -32601 });
    }
  }

  private setCookie(c: Record<string, unknown>): void {
    const domain = String(c.domain ?? (c.url ? new URL(String(c.url)).hostname : ""));
    this.cookies = this.cookies.filter((x) => !(x.name === c.name && x.domain === domain));
    this.cookies.push({ name: c.name, value: c.value, domain, path: c.path ?? "/", secure: c.secure === true, httpOnly: c.httpOnly === true, ...(c.sameSite ? { sameSite: c.sameSite } : {}) });
  }

  private async evaluate(expression: string, sid: string | undefined, byValue: boolean): Promise<Record<string, unknown>> {
    if (this.dialog) await new Promise<void>((resolve) => this.blockedEvaluates.push(resolve));
    const tab = this.tabOf(sid);
    const doc = tab.doc;
    if (expression.startsWith("/*camelrun:markdown*/")) {
      if (expression.includes("__root")) {
        const ref = /refs\.get\("(e\d+)"\)/.exec(expression)?.[1];
        if (!ref || this.elementOf(doc, ref) === null) return { result: { type: "object", value: { error: "stale_ref" } } };
        return { result: { type: "string", value: `**${doc.page.elements[this.elementOf(doc, ref)!]!.name}**` } };
      }
      return { result: { type: "string", value: `# ${doc.page.title}\n\n${doc.page.text ?? ""}` } };
    }
    const m = /^\/\*camelrun:([a-zA-Z]+)\*\/[\s\S]*\)\("[a-zA-Z]+", ([\s\S]*), (\d+)\)$/.exec(expression);
    if (!m) {
      if (expression === "globalThis") return { result: { type: "object", objectId: "global" } };
      return { result: { type: "string", value: `evaluated: ${expression.slice(0, 40)} secret-in-page sk-abcdefghijklmnopqrstuv` } };
    }
    const op = m[1]!;
    const args = JSON.parse(m[2]!) as Record<string, unknown>;
    const floor = Number(m[3]);
    const value = (v: unknown) => ({ result: { type: typeof v, value: v } });
    const need = (ref: unknown) => {
      const i = this.elementOf(doc, ref);
      return i;
    };
    switch (op) {
      case "snapshot": {
        this.ensureRefs(doc, floor);
        const lines: string[] = [];
        if (doc.page.text) lines.push(`- text: ${JSON.stringify(doc.page.text)}`);
        doc.page.elements.forEach((_, i) => lines.push(this.line(doc, i)));
        return value({ url: doc.url, title: doc.page.title, lines, n: doc.n });
      }
      case "point": {
        const i = need(args.ref);
        if (i === null) return value({ error: "stale_ref", ref: args.ref });
        const e = doc.page.elements[i]!;
        return value({ x: 100, y: 10 + 20 * i, what: `${e.role} ${JSON.stringify(e.name)} [ref=${String(args.ref)}]`, covered: e.covered ? 'dialog "Cookie banner"' : null, disabled: false });
      }
      case "rect": {
        const i = need(args.ref);
        if (i === null) return value({ error: "stale_ref", ref: args.ref });
        return value({ x: 0, y: 20 * i, width: 2, height: 1 });
      }
      case "focus": {
        const i = need(args.ref);
        if (i === null) return value({ error: "stale_ref", ref: args.ref });
        doc.focused = i;
        const e = doc.page.elements[i]!;
        return value({ what: `${e.role} ${JSON.stringify(e.name)}`, editable: e.type === "text" || e.type === "password", focused: true, readOnly: false, disabled: false });
      }
      case "fill": {
        const i = need(args.ref);
        if (i === null) return value({ error: "stale_ref", ref: args.ref });
        doc.values.set(i, String(args.value));
        return value({ what: `${doc.page.elements[i]!.role} ${JSON.stringify(doc.page.elements[i]!.name)}`, value: String(args.value) });
      }
      case "check": {
        const i = need(args.ref);
        if (i === null) return value({ error: "stale_ref", ref: args.ref });
        return value({ what: doc.page.elements[i]!.name, checked: doc.checked.get(i) ?? false });
      }
      case "select": {
        const i = need(args.ref);
        if (i === null) return value({ error: "stale_ref", ref: args.ref });
        const e = doc.page.elements[i]!;
        if (e.type !== "select") return value({ error: "not_select", what: e.name });
        const hit = (args.values as string[]).filter((v) => e.options?.includes(v));
        if (!hit.length) return value({ error: "no_option", what: e.name, options: e.options });
        doc.values.set(i, hit.join(", "));
        return value({ what: e.name, selected: hit });
      }
      case "upload": {
        const i = need(args.ref);
        if (i === null) return value({ error: "stale_ref", ref: args.ref });
        const e = doc.page.elements[i]!;
        if (e.type !== "file") return value({ error: "not_file_input", what: e.name });
        const files = (args.files as Array<{ name: string; base64: string }>).map((f) => `${f.name} (${Buffer.from(f.base64, "base64").length} bytes)`);
        doc.files.set(i, files);
        doc.values.set(i, (args.files as Array<{ name: string }>).map((f) => f.name).join(", "));
        return value({ what: e.name, files });
      }
      case "element": {
        const i = need(args.ref);
        if (i === null) return { result: { type: "object", value: { error: "stale_ref" } } };
        return byValue ? value({}) : { result: { type: "object", subtype: "node", objectId: `node-${i}` } };
      }
      case "text":
        if (args.ref !== undefined && need(args.ref) === null) return value({ error: "stale_ref", ref: args.ref });
        return value({ text: args.ref !== undefined ? doc.page.elements[need(args.ref)!]!.name : `${doc.page.title}\n${doc.page.text ?? ""}\n${doc.page.elements.map((e) => e.name).join("\n")}` });
      case "html":
        return value({ html: `<html><body><h1>${doc.page.title}</h1></body></html>` });
      case "scroll":
        return value({ before: { x: 0, y: 0 }, after: { x: 0, y: Number(args.dy ?? 0) }, max: { x: 0, y: 5000 } });
      case "wait": {
        const text = `${doc.page.title}\n${doc.page.text ?? ""}\n${doc.page.elements.map((e) => e.name).join("\n")}`;
        return value({
          url: doc.url,
          ready: "complete",
          ...(args.text !== undefined ? { text: text.includes(String(args.text)) } : {}),
          ...(args.textGone !== undefined ? { textGone: !text.includes(String(args.textGone)) } : {}),
          ...(args.selector !== undefined ? { selector: String(args.selector) === "h1" } : {}),
        });
      }
      case "download": {
        if (args.resolveOnly) {
          const i = args.ref !== undefined ? need(args.ref) : null;
          if (args.ref !== undefined && i === null) return value({ error: "stale_ref", ref: args.ref });
          return value({ url: i !== null ? (doc.page.elements[i]!.href ?? "") : new URL(String(args.url), doc.url).href });
        }
        this.downloadsServed.push(String(args.url));
        return value({ url: args.url, finalUrl: args.url, status: 200, contentType: "text/csv", size: 6, filename: "report.csv", base64: Buffer.from("a,b\n1,2").toString("base64").slice(0, 8) });
      }
      case "state": {
        const vp = this.emulation.get(`${sid}:Emulation.setDeviceMetricsOverride`) as { width?: number; height?: number } | undefined;
        return value({ url: doc.url, title: doc.page.title, ready: "complete", scroll: { x: 0, y: 0 }, viewport: { width: vp?.width ?? 780, height: vp?.height ?? 580 } });
      }
      case "storage": {
        let origin = "null";
        try {
          origin = new URL(doc.url).origin;
        } catch {
          // about:blank
        }
        return value({ origin, items: doc.storage, truncated: false });
      }
      default:
        return value(null);
    }
  }
}

// ---- a WebSocket server in front of a FakeBrowser (for workerd tests: the cdp provider record's URL) ----

function frame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let head: Buffer;
  if (len < 126) head = Buffer.from([0x81, len]);
  else if (len < 65536) head = Buffer.from([0x81, 126, len >> 8, len & 0xff]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function readFrames(buf: Buffer): { texts: string[]; rest: Buffer; closed: boolean } {
  const texts: string[] = [];
  let closed = false;
  for (;;) {
    if (buf.length < 2) break;
    const op = buf[0]! & 0x0f;
    let len = buf[1]! & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) break;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) break;
      len = Number(buf.readBigUInt64BE(2));
      off = 10;
    }
    const masked = (buf[1]! & 0x80) !== 0;
    const maskOff = off;
    if (masked) off += 4;
    if (buf.length < off + len) break;
    const data = Buffer.from(buf.subarray(off, off + len));
    if (masked) for (let i = 0; i < data.length; i++) data[i]! ^= buf[maskOff + (i % 4)]!;
    if (op === 0x1) texts.push(data.toString("utf8"));
    if (op === 0x8) closed = true;
    buf = buf.subarray(off + len);
  }
  return { texts, rest: buf, closed };
}

/**
 * Serves `browser` over WebSockets. `GET /json/version` answers as Chrome does, with a `webSocketDebuggerUrl` on
 * `reportedHost` (Chrome reports the address it bound, which callers may reach under another name).
 */
export async function serveFakeBrowser(
  browser: FakeBrowser,
  opts: { reportedHost?: string } = {},
): Promise<{ url: string; jsonVersionUrl: string; upgrades: IncomingHttpHeaders[]; paths: string[]; close(): Promise<void> }> {
  const upgrades: IncomingHttpHeaders[] = [];
  const paths: string[] = [];
  const sockets = new Set<Duplex>();
  let port = 0;
  const server: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "FakeBrowser/1", webSocketDebuggerUrl: `ws://${opts.reportedHost ?? `127.0.0.1:${port}`}/devtools/browser/fake-1234` }));
      return;
    }
    res.writeHead(426);
    res.end();
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    upgrades.push(req.headers);
    paths.push(req.url ?? "");
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const cdp = browser.socket();
    cdp.onMessage((d) => socket.write(frame(d)));
    cdp.onClose(() => socket.end());
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { texts, rest, closed } = readFrames(Buffer.concat([buf, chunk]));
      buf = rest;
      for (const t of texts) cdp.send(t);
      if (closed) {
        cdp.close();
        socket.end(Buffer.from([0x88, 0]));
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      cdp.close();
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  return {
    url: `ws://127.0.0.1:${port}/devtools/browser`,
    jsonVersionUrl: `http://127.0.0.1:${port}/json/version`,
    upgrades,
    paths,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
