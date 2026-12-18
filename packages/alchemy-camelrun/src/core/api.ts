// The lifecycle of each resource as plain async functions over the camelRun SDK (`@camelai/run`), with no Alchemy or
// Effect in them, so they run and are tested with node alone. src/<Resource>.ts wraps them in Alchemy providers.

import type { CamelRun } from "@camelai/run";

export type Client = CamelRun;

/** What a change to a resource's props needs: `replace` (destroy and create) or `update` (in place). */
export type Change = "replace" | "update";

/** An `ApiError`-like failure from the SDK (`CamelRunError`): status and the API's error code. */
export interface ApiFailure {
  readonly status?: number;
  readonly code?: string;
  readonly message: string;
}

export function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404;
}

/** The value, or undefined when the API answers 404. */
export async function orNotFound<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

/** Runs a delete, treating 404 as already deleted (Alchemy may retry a delete after its state write fails). */
export async function deleteIgnoringNotFound(p: () => Promise<unknown>): Promise<void> {
  try {
    await p();
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

export function sameList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export function defined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}
