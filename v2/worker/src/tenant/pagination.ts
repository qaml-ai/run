import { BadRequestError } from "../effect/errors.ts";

export function parsePaginationCursor(cursor?: string): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  const trimmed = String(cursor).trim();
  const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new BadRequestError({ code: "invalid_cursor", message: `Invalid pagination cursor '${cursor}'` });
  }
  return parsed;
}
