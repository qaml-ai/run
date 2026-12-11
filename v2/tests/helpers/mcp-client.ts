import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const MCP_ACCEPT = "application/json, text/event-stream";

export type McpResponseLike = {
  status?: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};

export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function parseSseJsonMessages(raw: string): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (!dataLines.length) continue;
    const payload = dataLines.join("\n");
    if (!payload) continue;
    try {
      out.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE comments/data
    }
  }
  return out;
}

export function parseSseOrJson(raw: string): Record<string, any> {
  if (raw.includes("data:")) {
    const lines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]!);
        if ("result" in parsed || "error" in parsed) return parsed;
      } catch {
        // Ignore non-JSON SSE comments/data
      }
    }
    if (lines.length > 0) return {};
  }
  return raw ? JSON.parse(raw) : {};
}

export async function readMcpResponse(res: McpResponseLike): Promise<{
  contentType: string;
  messages: Array<Record<string, any>>;
  resultMsg?: Record<string, any>;
}> {
  const contentType = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  if (contentType.includes("text/event-stream")) {
    const messages = parseSseJsonMessages(raw);
    const resultMsg = messages.find((m) => "result" in m || "error" in m);
    return { contentType, messages, resultMsg };
  }
  const parsed = raw ? JSON.parse(raw) : undefined;
  const messages = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const resultMsg = messages.find((m) => "result" in m || "error" in m);
  return { contentType, messages, resultMsg };
}

export async function readMcpJson(res: McpResponseLike): Promise<Record<string, any> | undefined> {
  return (await readMcpResponse(res)).resultMsg;
}

export function parseMcpToolResult(msg: Record<string, any>): {
  isError: boolean;
  text: string;
  json: Record<string, any>;
} {
  const result = msg.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
  const text = result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
  let json: Record<string, any> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    // Error responses may be plain text rather than JSON.
  }
  return {
    isError: Boolean(result?.isError) || Boolean(msg.error),
    text,
    json,
  };
}

export interface McpClient {
  rpc(method: string, params: Record<string, unknown>, bearer?: string): Promise<Record<string, any>>;
  call(
    name: string,
    args: Record<string, unknown>,
    bearer?: string,
  ): Promise<{ isError: boolean; text: string; json: Record<string, any> }>;
}

export function createMcpClient(opts: {
  send: (init: { headers: Record<string, string>; body: string }) => Promise<McpResponseLike>;
  defaultBearer: string | (() => string);
  onRawText?: (raw: string) => void;
  assertOkStatus?: boolean;
}): McpClient {
  let rpcId = 1;
  const resolveBearer = (bearer?: string) =>
    bearer ?? (typeof opts.defaultBearer === "function" ? opts.defaultBearer() : opts.defaultBearer);

  async function rpc(method: string, params: Record<string, unknown>, bearer?: string): Promise<Record<string, any>> {
    const res = await opts.send({
      headers: {
        authorization: `Bearer ${resolveBearer(bearer)}`,
        "content-type": "application/json",
        accept: MCP_ACCEPT,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    if (opts.assertOkStatus && res.status !== undefined) {
      assert.equal(res.status, 200, `${method} returned HTTP ${res.status}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const raw = await res.text();
    opts.onRawText?.(raw);
    if (contentType.includes("text/event-stream")) {
      return parseSseJsonMessages(raw).find((m) => "result" in m || "error" in m) ?? {};
    }
    if (raw.includes("data:")) {
      return parseSseOrJson(raw);
    }
    const parsed = raw ? JSON.parse(raw) : {};
    if (Array.isArray(parsed)) {
      return parsed.find((m) => "result" in m || "error" in m) ?? {};
    }
    return parsed as Record<string, any>;
  }

  async function call(name: string, args: Record<string, unknown>, bearer?: string) {
    const msg = await rpc("tools/call", { name, arguments: args }, bearer);
    return parseMcpToolResult(msg);
  }

  return { rpc, call };
}
