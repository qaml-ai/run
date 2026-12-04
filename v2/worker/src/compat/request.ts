import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isObject, JsonText } from "./schema.ts";

/** Only the bearer travels on; X-Admin-Key and X-Tenant-Id sent to a facade are ignored. */
export function requestWithBearer(request: Request, token: string): Request {
  return new Request(request.url, { headers: { authorization: `Bearer ${token}` } });
}

export function strictBearer(request: Request): string | null {
  return /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
}

const parseJson = Schema.decodeUnknownEffect(JsonText);

export function decodeJsonObject<E>(text: string, invalidJson: () => E, invalidObject = invalidJson) {
  return parseJson(text).pipe(
    Effect.mapError(invalidJson),
    Effect.flatMap((value) => isObject(value) ? Effect.succeed(value) : Effect.fail(invalidObject())),
  );
}
