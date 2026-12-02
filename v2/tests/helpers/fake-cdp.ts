/**
 * A stub Chrome DevTools endpoint for tests: a bare RFC 6455 WebSocket server on node:http (no dependency) that
 * answers the CDP commands `worker/src/lib/cdp.ts` sends with canned results, and records what it was sent.
 * Page scripts (`Runtime.evaluate`) are answered by recognising which of cdp.ts's scripts it is.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { Duplex } from "node:stream";

// Valid 2x1 PNG (same fixture as browser.test.ts).
export const FAKE_CDP_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4z8Dwn4EBAAj+Af/KOtJRAAAAAElFTkSuQmCC";

export interface FakeCdp {
  url: string;
  /** Each connection's upgrade headers, and every command, in order. */
  upgrades: IncomingHttpHeaders[];
  commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }>;
  close(): Promise<void>;
}

function frame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, len]) : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 0xff]) : Buffer.alloc(10);
  if (len >= 65536) {
    head[0] = 0x81;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Reads client frames (always masked) from `buf`; returns the texts and what is left. */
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

const AX_NODES = [
  { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Fake page" }, childIds: ["2", "3"] },
  { nodeId: "2", parentId: "1", ignored: true, role: { value: "generic" }, name: { value: "" }, childIds: ["4"] },
  { nodeId: "3", parentId: "1", role: { value: "heading" }, name: { value: "Hello" } },
  { nodeId: "4", parentId: "2", role: { value: "link" }, name: { value: "More" } },
];

function answer(method: string, params: Record<string, unknown>, state: { url: string }): Record<string, unknown> | { error: string } {
  switch (method) {
    case "Target.createTarget":
      return { targetId: "T1" };
    case "Target.createBrowserContext":
      return { browserContextId: "QA-CTX" };
    case "Target.disposeBrowserContext":
      return {};
    case "Target.attachToTarget":
      return { sessionId: "S1" };
    case "Page.navigate":
      state.url = String(params.url);
      return state.url.includes("fail-nav") ? { frameId: "F1", errorText: "net::ERR_NAME_NOT_RESOLVED" } : { frameId: "F1" };
    case "Runtime.evaluate": {
      const e = String(params.expression);
      if (e.includes("location.href")) return { result: { value: { finalUrl: state.url.includes("to-metadata") ? "http://169.254.169.254/latest" : state.url, title: "Fake page" } } };
      if (e.includes('"#".repeat')) return { result: { value: "# Hello\n\nFrom the fake CDP browser at " + state.url } };
      if (e.includes("outerHTML")) return { result: { value: "<html><body><h1>Hello</h1></body></html>" } };
      if (e.includes('querySelectorAll("a[href]")')) return { result: { value: ["https://example.com/a", "https://example.org/b"] } };
      if (e.includes(".map((selector) =>")) return { result: { value: [{ selector: "h1", results: [{ text: "Hello", html: "Hello", attributes: [], height: 10, width: 20, top: 0, left: 0 }] }] } };
      if (e.startsWith("!!document.querySelector")) return { result: { value: true } };
      if (e.includes("getBoundingClientRect") && e.includes("scrollIntoView")) return { result: { value: { x: 0, y: 0, width: 2, height: 1 } } };
      if (e.includes("throw-me")) return { result: {}, exceptionDetails: { text: "boom" } };
      return { result: { value: null } };
    }
    case "Accessibility.getFullAXTree":
      return { nodes: AX_NODES };
    case "Page.getLayoutMetrics":
      return { cssContentSize: { width: 2, height: 1 } };
    case "Page.captureScreenshot":
      return { data: FAKE_CDP_PNG_BASE64 };
    case "Page.enable":
    case "Page.setLifecycleEventsEnabled":
    case "Emulation.setDeviceMetricsOverride":
    case "Target.closeTarget":
      return {};
    default:
      return { error: `unknown method ${method}` };
  }
}

/** Starts the stub on 127.0.0.1; `requireHeader` makes it refuse upgrades without that header value. */
export async function startFakeCdp(opts: { requireHeader?: [string, string] } = {}): Promise<FakeCdp> {
  const upgrades: IncomingHttpHeaders[] = [];
  const commands: FakeCdp["commands"] = [];
  const sockets = new Set<Duplex>();
  const server: Server = createServer((_req, res) => {
    res.writeHead(426);
    res.end("upgrade required");
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    upgrades.push(req.headers);
    if (opts.requireHeader && req.headers[opts.requireHeader[0].toLowerCase()] !== opts.requireHeader[1]) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const state = { url: "about:blank" };
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { texts, rest, closed } = readFrames(Buffer.concat([buf, chunk]));
      buf = rest;
      for (const text of texts) {
        const msg = JSON.parse(text) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
        const params = msg.params ?? {};
        commands.push({ method: msg.method, params, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) });
        const out = answer(msg.method, params, state);
        const reply = "error" in out ? { id: msg.id, error: { code: -32601, message: out.error } } : { id: msg.id, result: out };
        socket.write(frame(JSON.stringify({ ...reply, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) })));
        if (msg.method === "Page.navigate" && !("errorText" in out)) {
          for (const ev of [
            { method: "Page.domContentEventFired", params: {} },
            { method: "Page.loadEventFired", params: {} },
            { method: "Page.lifecycleEvent", params: { name: "networkAlmostIdle" } },
            { method: "Page.lifecycleEvent", params: { name: "networkIdle" } },
          ]) {
            socket.write(frame(JSON.stringify({ ...ev, sessionId: "S1" })));
          }
        }
      }
      if (closed) socket.end(Buffer.from([0x88, 0]));
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `ws://127.0.0.1:${port}/devtools/browser`,
    upgrades,
    commands,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
