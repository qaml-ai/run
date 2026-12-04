import type { JsonValue } from "@earendil-works/chord/json";
import * as Schema from "effect/Schema";
import { getAgentStub } from "../../agent-do.ts";
import { verifyToolCallbackToken } from "../../tool-identity.ts";
import { ApiError } from "../../types.ts";
import { route } from "../routes.ts";
import { decodeOrBadRequest, readBoundedRequestText, webJson } from "../support.ts";

/**
 * The callback of an async webhook tool: the tool's server POSTs the result of a call it answered with `202 Accepted`.
 * Not a tenant API route: it is authenticated by the call's own bearer token (signed with the runtime's tool identity
 * key, see `signToolCallbackToken`), which names the tenant, agent, run and call and expires with the call's wait.
 * Idempotent: the first result wins, and a retry gets `200 {"status":"duplicate"}`.
 */
const MAX_TOOL_CALLBACK_BYTES = 1_100_000;

const jsonBody = Schema.fromJsonString(Schema.Unknown);
const isObject = Schema.is(Schema.ObjectKeyword);

export const toolCallbacksRoutes = route("POST", "/v2/tool-callbacks/:callId", async ({ request, env, params }) => {
  const header = request.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (!token) throw new ApiError(401, "unauthorized", "A callback needs the bearer token sent with the call");
  const claims = await verifyToolCallbackToken(env, token);
  if (claims.callId !== params.callId) throw new ApiError(403, "forbidden", "The token is for another call");
  const raw = await readBoundedRequestText(request, MAX_TOOL_CALLBACK_BYTES);
  const body = decodeOrBadRequest(jsonBody, raw, "The callback body must be JSON");
  if (!isObject(body) || Array.isArray(body) || !("error" in body || "result" in body)) {
    throw new ApiError(400, "invalid_request", 'The callback body must be {"result": ...} or {"error": "..."}');
  }
  const record = body as Record<string, JsonValue>;
  const hasError = "error" in record;
  const outcome = await getAgentStub(env, claims.agent).deliverToolCallback({
    tenantId: claims.tenant,
    runId: claims.runId,
    callId: claims.callId,
    ok: !hasError,
    ...(hasError
      ? { error: typeof record.error === "string" ? record.error : JSON.stringify(record.error) }
      : { result: record.result ?? null }),
  });
  if (outcome === "delivered") return webJson({ status: "accepted" });
  if (outcome === "duplicate") return webJson({ status: "duplicate" });
  if (outcome === "rejected") throw new ApiError(403, "forbidden", "The callback does not match the parked call");
  throw new ApiError(410, "tool_call_closed", "The call is no longer waiting for a result (it finished, timed out or was cancelled)");
});
