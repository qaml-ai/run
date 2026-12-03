import type { JsonValue } from "@earendil-works/chord/json";
import * as Schema from "effect/Schema";
import { randomId } from "../crypto.ts";
import { boundedToolAnswer } from "../pi/custom-tool-parks.ts";
import { ApiError, type AgentEventRecord } from "../types.ts";

/** The hibernatable-socket tag of compatibility-API streams that take `notice` frames (`notifyCompatWatchers`). */
const COMPAT_WATCH_TAG = "compat-watch";

interface WsAttachment {
  tools: string[];
  /** Stable for the life of the connection; a parked tool call remembers the socket it went to. */
  id?: string;
}

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface SocketHost {
  getContext(): DurableObjectState;
  ensureSql(): void;
  ensureWatchingActiveRun(): void;
  parkedWaitsExist(): boolean;
  deliverToolAnswer(taskId: number, callId: string, answer: ReturnType<typeof boundedToolAnswer>): Promise<string>;
}

export class AgentSockets {
  private readonly host: SocketHost;

  constructor(host: SocketHost) {
    this.host = host;
  }

  private get ctx(): DurableObjectState {
    return this.host.getContext();
  }

  dispatchLiveEvent(record: AgentEventRecord): void {
    const wsPayload = JSON.stringify({
      type: "event",
      seq: record.seq,
      runId: record.runId,
      event: {
        type: record.type,
        data: record.data,
        createdAt: record.createdAt,
      },
    });

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(wsPayload);
      } catch {
        // Closed socket
      }
    }
  }

  findSocketForTool(toolName: string): WebSocket | null {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = ws.deserializeAttachment() as WsAttachment | null;
        if (attachment?.tools?.includes(toolName)) {
          return ws;
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  /**
   * Sends a tool call to the client socket that registered the tool. `onSocket` runs before the frame goes out, so
   * the park that waits for the answer is already on record when a fast client replies. Nothing waits in memory:
   * the answer arrives in `webSocketMessage` and is delivered to the parked tool call as a signal.
   */
  dispatchWebSocketTool(
    name: string,
    args: Record<string, unknown>,
    callId: string,
    onSocket: (socketId: string) => void,
  ): void {
    const ws = this.findSocketForTool(name);
    if (!ws) {
      throw new Error(`No connected WebSocket registered tool '${name}'`);
    }
    const attachment = ws.deserializeAttachment() as WsAttachment | null;
    onSocket(attachment?.id ?? "");
    ws.send(JSON.stringify({ type: "tool_call", callId, name, args }));
  }

  /** Fails (or answers) the parked tool calls that went to one socket or are named by `callId`. */
  private async deliverClientToolAnswers(
    rows: Array<{ task_id: number; call_id: string }>,
    answer: (callId: string) => { ok: boolean; result?: JsonValue; error?: string; at: number },
  ): Promise<void> {
    for (const row of rows) {
      try {
        const result = await this.host.deliverToolAnswer(row.task_id, row.call_id, answer(row.call_id));
        if (result === "invalid") console.warn({ message: "Client tool result was invalid", callId: row.call_id });
      } catch (error) {
        console.warn({
          message: "Client tool result delivery failed",
          callId: row.call_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private failParkedToolCallsOfSocket(ws: WebSocket, reason: string): Promise<void> {
    if (!this.host.parkedWaitsExist()) return Promise.resolve();
    let id: string | undefined;
    try {
      id = (ws.deserializeAttachment() as WsAttachment | null)?.id;
    } catch {
      // the attachment of a closed socket is not always readable
    }
    if (!id) return Promise.resolve();
    const rows = this.ctx.storage.sql
      .exec<{ task_id: number; call_id: string; detail: string | null }>(
        `SELECT task_id, call_id, detail FROM parked_waits WHERE kind = 'ws_tool' AND call_id IS NOT NULL AND until_at > 0`,
      )
      .toArray()
      .filter((row) => {
        try {
          return (JSON.parse(row.detail ?? "{}") as { socket?: string }).socket === id;
        } catch {
          return false;
        }
      });
    return this.deliverClientToolAnswers(rows, () => ({ ok: false, error: reason, at: Date.now() }));
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.host.ensureSql();
    const raw =
      typeof message === "string" ? message : new TextDecoder().decode(new Uint8Array(message));
    let parsed: Record<string, unknown>;
    try {
      parsed = decodeFrame(raw) as Record<string, unknown>;
    } catch {
      ws.send(JSON.stringify({ type: "error", message: "Invalid JSON WebSocket frame" }));
      return;
    }

    const msgType = parsed.type;
    if (msgType === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      return;
    }

    if (msgType === "register_tools") {
      const tools = Array.isArray(parsed.tools)
        ? parsed.tools.filter((t): t is string => typeof t === "string")
        : [];
      let id: string | undefined;
      try {
        id = (ws.deserializeAttachment() as WsAttachment | null)?.id;
      } catch {
        // a new socket has no attachment yet
      }
      ws.serializeAttachment({ tools, id: id ?? randomId("ws", 6) } satisfies WsAttachment);
      ws.send(JSON.stringify({ type: "tools_registered", tools }));
      return;
    }

    if (msgType === "tool_result") {
      const callId = typeof parsed.callId === "string" ? parsed.callId : "";
      const row = this.host.parkedWaitsExist()
        ? this.ctx.storage.sql
            .exec<{ task_id: number; call_id: string; detail: string | null }>(
              `SELECT task_id, call_id, detail FROM parked_waits WHERE kind = 'ws_tool' AND call_id = ?1 AND until_at > 0`,
              callId,
            )
            .toArray()[0]
        : undefined;
      if (!row) {
        // The call timed out or was cancelled (or never existed): there is nothing parked to answer.
        console.warn({ message: "WebSocket tool result without a parked call", callId });
        return;
      }
      // Only a socket that registered the tool (or the one the call went to) may answer it.
      let sender: WsAttachment | null = null;
      try {
        sender = ws.deserializeAttachment() as WsAttachment | null;
      } catch {
        sender = null;
      }
      const target = (() => {
        try {
          return JSON.parse(row.detail ?? "{}") as { socket?: string; tool?: string };
        } catch {
          return {};
        }
      })();
      const allowed =
        (target.socket && sender?.id === target.socket) || (target.tool && sender?.tools?.includes(target.tool));
      if (!allowed) {
        console.warn({ message: "WebSocket tool result from a socket that did not register the tool", callId });
        return;
      }
      const answer = boundedToolAnswer(
        { result: parsed.result, error: parsed.error },
        Date.now(),
      );
      await this.deliverClientToolAnswers([row], () => answer);
      return;
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    await this.failParkedToolCallsOfSocket(ws, `Tool WebSocket closed (${code}): ${reason || "disconnected"}`);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.failParkedToolCallsOfSocket(
      ws,
      error instanceof Error ? error.message : "WebSocket error during tool call",
    );
  }

  async notifyCompatWatchers(): Promise<number> {
    let sent = 0;
    for (const ws of this.ctx.getWebSockets(COMPAT_WATCH_TAG)) {
      try {
        ws.send(JSON.stringify({ type: "notice", notice: "compat_changed" }));
        sent++;
      } catch {
        // Closed socket
      }
    }
    return sent;
  }

  upgrade(request: Request, url: URL): Response {
    const upgrade = request.headers.get("upgrade") ?? request.headers.get("Upgrade") ?? "";
    if (upgrade.toLowerCase() !== "websocket") {
      throw new ApiError(426, "upgrade_required", "Expected WebSocket Upgrade header");
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // `?notices=compat`: a compatibility-API stream (Claude Managed Agents) that also wants `notice` frames when
    // the facade changes its session document (`notifyCompatWatchers`). Other sockets never get them.
    this.ctx.acceptWebSocket(server, url.searchParams.get("notices") === "compat" ? [COMPAT_WATCH_TAG] : []);
    server.serializeAttachment({
      tools: [],
    } satisfies WsAttachment);
    this.host.ensureWatchingActiveRun();
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  }
}
