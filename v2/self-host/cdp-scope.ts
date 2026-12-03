/**
 * CDP helpers for the self-host BrowserShim's sessions (`browser-sessions.ts`), with no Workers imports so they run
 * under Node in tests too.
 *
 * `ScopedCdpProxy` keeps one connection inside one browser context of a Chrome that other sessions share: new tabs
 * open in the context, `Target.getTargets` and target events show only its targets, a target or CDP session of
 * another context is "not found", browser-level methods outside the few camelRun's session manager uses are refused,
 * and Browser Run's own methods (`Cloudflare.*`) answer `browser_live_view_unsupported`.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { openWorkersCdpSocket, type CdpEndpoint, type CdpSocketOpener } from "../worker/src/lib/cdp.ts";

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  sessionId?: string;
}

const messageFields = Schema.Record(Schema.String, Schema.Unknown);
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(messageFields),
  result: Schema.optionalKey(messageFields),
  error: Schema.optionalKey(Schema.StructWithRest(Schema.Struct({
    code: Schema.optionalKey(Schema.Number),
    message: Schema.optionalKey(Schema.String),
  }), [messageFields])),
  sessionId: Schema.optionalKey(Schema.String),
})));

type Pending =
  | { kind: "forward"; clientId: number; sessionId?: string; method: string }
  | { kind: "check"; client: CdpMessage };

/** Chrome's own answer for a target it does not have: what a target of another context looks like from inside. */
const NO_TARGET = "No target with given id found";
const NO_SESSION = "Session with given id not found.";

/**
 * Scopes one CDP connection to one browser context. Client ids are renumbered upstream, so a check the proxy makes
 * on its own (`Target.getTargetInfo` before acting on a target) never collides with the client's.
 */
export class ScopedCdpProxy {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  /** CDP sessions (flattened) attached to targets in this context, on this connection. */
  private readonly sessions = new Set<string>();
  private readonly contextId: string;
  private readonly up: (data: string) => void;
  private readonly down: (data: string) => void;

  constructor(contextId: string, up: (data: string) => void, down: (data: string) => void) {
    this.contextId = contextId;
    this.up = up;
    this.down = down;
  }

  private send(m: CdpMessage, p: Pending): void {
    const id = this.next++;
    this.pending.set(id, p);
    this.up(JSON.stringify({ id, method: m.method, params: m.params ?? {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
  }

  private forward(m: CdpMessage, params: Record<string, unknown>): void {
    this.send({ method: m.method, params, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }, {
      kind: "forward",
      clientId: m.id!,
      method: m.method!,
      ...(m.sessionId ? { sessionId: m.sessionId } : {}),
    });
  }

  private reject(m: CdpMessage, code: number, message: string): void {
    this.down(JSON.stringify({ id: m.id, error: { code, message }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
  }

  private inContext(info: unknown): boolean {
    return !!info && typeof info === "object" && (info as { browserContextId?: unknown }).browserContextId === this.contextId;
  }

  fromClient(raw: string): void {
    const m = Option.getOrUndefined(decodeMessage(raw));
    if (m?.id === undefined || m.method === undefined) return;
    const params = m.params ?? {};
    if (m.sessionId && !this.sessions.has(m.sessionId)) return this.reject(m, -32001, NO_SESSION);
    if (m.method.startsWith("Cloudflare.")) {
      // -32601 as for any method a browser lacks: the session manager reports browser_engine_unsupported.
      return this.reject(
        m,
        -32601,
        `browser_live_view_unsupported: ${m.method} is a Cloudflare Browser Run method (Live View, handoff); the self-host BrowserShim's Chromium does not have it`,
      );
    }
    if (m.sessionId) return this.forward(m, params);
    switch (m.method) {
      case "Browser.getVersion":
        return this.forward(m, {});
      case "Target.getTargets":
        return this.forward(m, {});
      case "Target.createTarget":
        return this.forward(m, { ...params, browserContextId: this.contextId });
      case "Target.attachToTarget":
      case "Target.closeTarget":
      case "Target.activateTarget":
      case "Target.getTargetInfo": {
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        if (!targetId) return this.reject(m, -32602, "targetId is required");
        return this.send({ method: "Target.getTargetInfo", params: { targetId } }, { kind: "check", client: m });
      }
      case "Target.detachFromTarget": {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!this.sessions.has(sid)) return this.reject(m, -32001, NO_SESSION);
        return this.forward(m, { sessionId: sid });
      }
      default:
        return this.reject(
          m,
          -32601,
          `browser_cdp_unsupported: ${m.method} is not available at the browser level of a self-hosted browser session (it is scoped to one browser context); send page commands on a target's session`,
        );
    }
  }

  fromUpstream(raw: string): void {
    const m = Option.getOrUndefined(decodeMessage(raw));
    if (!m) return;
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (p.kind === "check") return this.checked(p.client, m);
      let result = m.result;
      if (!m.error && result) {
        if (p.method === "Target.getTargets" && !p.sessionId) {
          const infos = Array.isArray(result.targetInfos) ? result.targetInfos : [];
          result = { ...result, targetInfos: infos.filter((t) => this.inContext(t)) };
        } else if (p.method === "Target.attachToTarget" && typeof result.sessionId === "string") {
          this.sessions.add(result.sessionId);
        }
      }
      this.down(JSON.stringify({ id: p.clientId, ...(m.error ? { error: m.error } : { result: result ?? {} }), ...(p.sessionId ? { sessionId: p.sessionId } : {}) }));
      return;
    }
    if (typeof m.method !== "string") return;
    const params = m.params ?? {};
    if (m.sessionId && !this.sessions.has(m.sessionId)) return;
    switch (m.method) {
      case "Target.attachedToTarget":
        if (!this.inContext(params.targetInfo)) return;
        if (typeof params.sessionId === "string") this.sessions.add(params.sessionId);
        break;
      case "Target.detachedFromTarget":
        if (typeof params.sessionId !== "string" || !this.sessions.has(params.sessionId)) return;
        this.sessions.delete(params.sessionId);
        break;
      case "Target.targetCreated":
      case "Target.targetInfoChanged":
        if (!this.inContext(params.targetInfo)) return;
        break;
      default:
        // Other browser-level events (targetDestroyed, targetCrashed, ...) name no context: not passed on.
        if (!m.sessionId) return;
    }
    this.down(raw);
  }

  /** The answer to the proxy's own `Target.getTargetInfo`: act on the target only when it is in this context. */
  private checked(client: CdpMessage, reply: CdpMessage): void {
    if (reply.error || !this.inContext(reply.result?.targetInfo)) return this.reject(client, -32602, NO_TARGET);
    if (client.method === "Target.getTargetInfo") {
      this.down(JSON.stringify({ id: client.id, result: reply.result }));
      return;
    }
    const params = { ...(client.params ?? {}) };
    // Only the flattened protocol: sessionIds on this connection, which the proxy can scope.
    if (client.method === "Target.attachToTarget") params.flatten = true;
    this.forward(client, params);
  }
}

const command = Effect.fn("BrowserShim.cdpCommand")(function* (
  endpoint: CdpEndpoint, method: string, params: Record<string, unknown>, open: CdpSocketOpener, timeoutMs: number,
) {
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({ try: (signal) => open(endpoint, signal), catch: (error) => error }),
    (socket) => Effect.callback<Record<string, unknown>, Error>((resume) => {
      const fail = (message: string) => resume(Effect.fail(new Error(message)));
      socket.onMessage((raw) => {
        const m = Option.getOrUndefined(decodeMessage(raw));
        if (m?.id !== 1) return;
        if (m.error) fail(`${method} failed: ${m.error.message ?? "error"}`);
        else resume(Effect.succeed(m.result ?? {}));
      });
      socket.onClose((reason) => fail(`the CDP connection closed before ${method} answered: ${reason}`));
      socket.send(JSON.stringify({ id: 1, method, params }));
    }).pipe(Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(new Error(`${method} did not answer in ${timeoutMs} ms`)),
    })),
    (socket) => Effect.sync(() => socket.close()),
  );
});

/** One CDP command on a connection of its own (the session's context lifecycle). */
export function cdpCommand(
  endpoint: CdpEndpoint,
  method: string,
  params: Record<string, unknown>,
  open: CdpSocketOpener = openWorkersCdpSocket,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  return Effect.runPromise(command(endpoint, method, params, open, timeoutMs));
}
