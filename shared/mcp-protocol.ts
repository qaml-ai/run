import * as Schema from "effect/Schema";

const protocols = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
export const MCP_MAX_BATCH_SIZE = 100;
export const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

const optional = Schema.optionalKey;
const jsonrpc = Schema.Literal("2.0");
const id = Schema.Union([Schema.String, Schema.Int]);
const object = Schema.Record(Schema.String, Schema.Unknown);
const rpcResult = Schema.Struct({ jsonrpc, id, result: object });
const rpcErrorReply = Schema.Struct({
  jsonrpc, id: optional(id),
  error: Schema.StructWithRest(Schema.Struct({ code: Schema.Int, message: Schema.String }), [object]),
});
const progressToken = optional(id);
const meta = Schema.StructWithRest(Schema.Struct({ progressToken }), [object]);
const metaWithRelatedTask = Schema.StructWithRest(Schema.Struct({
  progressToken,
  "io.modelcontextprotocol/related-task": optional(Schema.Struct({ taskId: Schema.String })),
}), [object]);

export type RpcId = typeof id.Type;
export type RpcReply = typeof rpcResult.Type | typeof rpcErrorReply.Type;

export function mcpRequestDecoder(checkRelatedTask: boolean) {
  const params = Schema.StructWithRest(
    Schema.Struct({ _meta: optional(checkRelatedTask ? metaWithRelatedTask : meta) }), [object],
  );
  const request = Schema.Struct({ jsonrpc, method: Schema.String, id: optional(id), params: optional(params) });
  const message = Schema.Union([request, rpcResult, rpcErrorReply]);
  return { request, message, decode: Schema.decodeUnknownResult(Schema.Array(message), { onExcessProperty: "error" }) };
}

export const decodeMcpToolCall = Schema.decodeUnknownResult(Schema.Struct({
  name: Schema.String, arguments: optional(object), task: optional(Schema.Struct({ ttl: optional(Schema.Finite) })),
}));

export const rpcFailure = (id: RpcId | null, code: number, message: string) => ({
  jsonrpc: "2.0" as const, id, error: { code, message },
});

export function mcpProtocolVersion(requested: string) {
  return protocols.includes(requested) ? requested : protocols[0];
}

export function mcpProtocolError(initializing: boolean, batchSize: number, version: string | null) {
  if (initializing && batchSize > 1) {
    return { code: -32600, message: "Invalid Request: Only one initialization request is allowed" };
  }
  if (!initializing && version !== null && !protocols.includes(version)) {
    return {
      code: -32000,
      message: `Bad Request: Unsupported protocol version: ${version} (supported versions: ${protocols.join(", ")})`,
    };
  }
}

export function mcpMediaTypeError(headers: Headers, strictContentType = false) {
  const accept = headers.get("accept");
  if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
    return { status: 406, message: "Not Acceptable: Client must accept both application/json and text/event-stream" };
  }
  const contentType = headers.get("content-type") ?? "";
  if (contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json" ||
      (strictContentType && contentType.replace(/"(?:[^"\\]|\\.)*"/g, "").includes(","))) {
    return { status: 415, message: "Unsupported Media Type: Content-Type must be application/json" };
  }
}
