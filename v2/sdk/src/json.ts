import { Result, Schema } from "effect";

export const decodeJson = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown));

export function parseJson(text: string): unknown {
  // Recover the original SyntaxError for Promise callers when decoding fails.
  return Result.getOrElse(decodeJson(text), () => JSON.parse(text));
}
