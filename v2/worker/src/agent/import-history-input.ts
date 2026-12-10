import type { ImportHistoryBody } from "./history.ts";
import { ApiError, type StoredMessage } from "../types.ts";

/**
 * Validates and normalizes `POST /v2/agents/:idOrKey/import-history` input, shared 1:1 by REST and Hosted MCP.
 */
export function normalizeImportHistoryInput(body: unknown): ImportHistoryBody {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  const obj = body as {
    messages?: unknown;
    append?: unknown;
    compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
    appendFromAgentId?: unknown;
  };
  if (obj.messages !== undefined && !Array.isArray(obj.messages)) {
    throw new ApiError(400, "invalid_request", "`messages` must be an array");
  }
  if (
    obj.appendFromAgentId !== undefined &&
    obj.appendFromAgentId !== null &&
    typeof obj.appendFromAgentId !== "string"
  ) {
    throw new ApiError(400, "invalid_request", "`appendFromAgentId` must be a string or null");
  }
  return {
    messages: obj.messages as StoredMessage[] | undefined,
    append: Boolean(obj.append),
    compaction: obj.compaction ?? null,
    appendFromAgentId: (obj.appendFromAgentId as string | null | undefined) ?? null,
  };
}
