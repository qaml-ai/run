import { isUpdatingCode, updatingError } from "../../../shared/updating.ts";
import { isMissingRpcMethod } from "../tenant-rpc.ts";
import { extractApiError, jsonResponse } from "../types.ts";

/** Only normalize at the client boundary. Inside the Worker these codes can have distinct recovery paths. */
export function asUpdatingError(err: unknown) {
  const api = extractApiError(err);
  if (api?.status === 503 && (isUpdatingCode(api.code, api.message) || api.unavailableReason === "updating")) {
    return updatingError(api.code, api.retryAfterSeconds);
  }
  if (isMissingRpcMethod(err)) return updatingError("do_update_pending");
}

export function errorResponse(status: number, code: string, message: string, providerError?: string): Response {
  return toApiErrorResponse({ status, code, message, providerError });
}

export function toApiErrorResponse(err: unknown): Response {
  const update = asUpdatingError(err);
  if (update) return jsonResponse({ error: update }, 503, { "Retry-After": String(update.retryAfterSeconds) });
  const apiErr = extractApiError(err);
  if (apiErr) {
    const { status, ...error } = apiErr;
    return jsonResponse({ error }, status);
  }
  const message = err instanceof Error ? err.message : String(err);
  return jsonResponse({ error: { code: "internal_error", message } }, 500);
}
