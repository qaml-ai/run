import { ApiError, type RepoTokenMode } from "../types.ts";

export const REPO_TOKEN_MIN_TTL_SECONDS = 60;
export const REPO_TOKEN_DEFAULT_TTL_SECONDS = 3_600;
export const REPO_TOKEN_MAX_TTL_SECONDS = 86_400;
export const REPO_TOKENS_MAX_ACTIVE = 100;

const REPO_TOKEN_MAX_LABEL_LENGTH = 128;

export function parseRepoTokenCreateBody(body: unknown): {
  mode: RepoTokenMode;
  ttlSeconds: number;
  label: string | null;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  const input = body as { mode?: unknown; ttlSeconds?: unknown; label?: unknown };
  if (input.mode !== "read" && input.mode !== "write") {
    throw new ApiError(400, "invalid_request", "`mode` must be 'read' or 'write'");
  }
  let ttlSeconds = REPO_TOKEN_DEFAULT_TTL_SECONDS;
  if (input.ttlSeconds !== undefined) {
    if (
      typeof input.ttlSeconds !== "number" ||
      !Number.isInteger(input.ttlSeconds) ||
      input.ttlSeconds < REPO_TOKEN_MIN_TTL_SECONDS ||
      input.ttlSeconds > REPO_TOKEN_MAX_TTL_SECONDS
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        `\`ttlSeconds\` must be an integer between ${REPO_TOKEN_MIN_TTL_SECONDS} and ${REPO_TOKEN_MAX_TTL_SECONDS}`,
      );
    }
    ttlSeconds = input.ttlSeconds;
  }
  let label: string | null = null;
  if (input.label !== undefined && input.label !== null) {
    if (typeof input.label !== "string") {
      throw new ApiError(400, "invalid_request", "`label` must be a string");
    }
    const trimmed = input.label.trim();
    if (trimmed.length > REPO_TOKEN_MAX_LABEL_LENGTH) {
      throw new ApiError(400, "invalid_request", `\`label\` must be at most ${REPO_TOKEN_MAX_LABEL_LENGTH} characters`);
    }
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new ApiError(400, "invalid_request", "`label` must not contain control characters");
    }
    label = trimmed || null;
  }
  return { mode: input.mode, ttlSeconds, label };
}
