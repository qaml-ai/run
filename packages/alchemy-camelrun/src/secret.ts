import * as Redacted from "effect/Redacted";

/**
 * A secret prop: a `Redacted` (from `Config.Redacted("NAME")` or `Redacted.make`) or a plain string. Alchemy masks
 * `Redacted` values in plans and logs and stores them in state, encrypted when the state store has a
 * `StateEncryption` layer (see the README).
 */
export type Secret = string | Redacted.Redacted<string>;

export function reveal(value: Secret): string;
export function reveal(value: Secret | undefined): string | undefined;
export function reveal(value: Secret | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Redacted.isRedacted(value) ? Redacted.value(value as Redacted.Redacted<string>) : value;
}

export function revealHeaders(headers: Record<string, Secret> | undefined): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, reveal(v)]));
}

export function redact(value: string | undefined): Redacted.Redacted<string> | undefined {
  return value === undefined ? undefined : Redacted.make(value);
}
