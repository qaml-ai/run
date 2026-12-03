/**
 * A long-lived Chrome DevTools Protocol connection for browser sessions: commands with per-call deadlines, every event
 * to any number of listeners, and a clear error when the socket closes. Unlike `lib/cdp.ts` (one Quick Action per
 * connection), a session keeps this open across tool calls while the Durable Object lives.
 */
import * as Effect from "effect/Effect";
import type { CdpSocket } from "../lib/cdp.ts";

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
  constructor(reason: string) {
    super(`the browser connection closed: ${reason}`);
    this.name = "CdpClosedError";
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

export class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, { method: string; resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Set<(e: CdpEvent) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private closedReason: string | null = null;
  /** When the last command was sent (for keep-alive pings). */
  lastSentAt = Date.now();

  private readonly socket: CdpSocket;

  constructor(socket: CdpSocket) {
    this.socket = socket;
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
        clearTimeout(p.timer);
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

  private markClosed(reason: string): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    const err = new CdpClosedError(reason);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const l of [...this.closeListeners]) l(reason);
  }

  readonly sendEffect = Effect.fn("CdpConnection.send")((
    method: string,
    params: Record<string, unknown> = {},
    opts: { sessionId?: string; timeoutMs?: number } = {},
  ) => Effect.callback<Record<string, unknown>, Error>((resume) => {
    if (this.closedReason) return resume(Effect.fail(new CdpClosedError(this.closedReason)));
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const timer = setTimeout(() => {
      this.pending.delete(id);
      resume(Effect.fail(new CdpTimeoutError(method, timeoutMs)));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      this.pending.delete(id);
    };
    this.pending.set(id, {
      method, timer,
      resolve: (value) => resume(Effect.succeed(value)),
      reject: (error) => resume(Effect.fail(error)),
    });
    try {
      this.socket.send(JSON.stringify({ id, method, params, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) }));
      this.lastSentAt = Date.now();
    } catch (err) {
      cleanup();
      resume(Effect.fail(err instanceof Error ? err : new Error(String(err))));
    }
    return Effect.sync(cleanup);
  }));

  send(method: string, params: Record<string, unknown> = {}, opts: { sessionId?: string; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    return Effect.runPromise(this.sendEffect(method, params, opts));
  }

  on(listener: (e: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Resolves with the first event `match` accepts, or rejects after `timeoutMs` (or when the connection closes). */
  waitFor(match: (e: CdpEvent) => boolean, timeoutMs: number, what: string): Promise<CdpEvent> {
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
      const timer = setTimeout(() => {
        cleanup();
        reject(new CdpTimeoutError(what, timeoutMs));
      }, timeoutMs);
      const cleanup = () => {
        off();
        offClose();
        clearTimeout(timer);
      };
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
