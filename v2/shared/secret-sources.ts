/**
 * Where a shared platform secret comes from. Some secrets are the same value on more than one camelRun Worker
 * (ADMIN_SECRET on the API and ingress Workers, SCAN_LOGIN_SECRET on the API and scan-login edge Workers, ...). On
 * Cloudflare they can live once in Secrets Store and be bound to every Worker that needs them, so a rotation is one
 * change. `SECRET_SOURCES` says, per secret, where its value is:
 *
 *   SECRET_SOURCES = "ADMIN_SECRET=store,TURNSTILE_SECRET=store"
 *
 * - `worker` (the default for a name not listed): a Worker secret, `wrangler secret put ADMIN_SECRET`.
 * - `store`: the Secrets Store binding `STORE_ADMIN_SECRET` (`secrets_store_secrets` in the wrangler config), read
 *   with `await env.STORE_ADMIN_SECRET.get()`.
 * - `env`: a self-host environment variable of the same name. It reads like `worker`; the name is for the config and
 *   its error messages.
 *
 * Nothing falls back: a secret set to `store` is never read from a Worker secret of the same name, and a missing
 * binding or a failed read is a named error (`secret_binding_missing`, `secret_store_unavailable`) on the request
 * that needs the value.
 *
 * The Workers' entry points (`fetch`, the Hono app, `scheduled`) call `withSecretSources(env)` once per invocation,
 * so code below them reads `env.ADMIN_SECRET` as before. Durable Objects and Workflows get the runtime's env, which
 * has the binding and not the value: code there calls `await readSecret(env, name)`
 * (`tests/secret-sources.test.ts` checks that). No value is cached between invocations, so an updated store value
 * is used by the next request.
 */

/** The secrets that may come from Secrets Store, and the binding each one is read from. */
export const STORE_SECRET_BINDINGS = {
  ADMIN_SECRET: "STORE_ADMIN_SECRET",
  CONSOLE_SESSION_SECRET: "STORE_CONSOLE_SESSION_SECRET",
  SCAN_LOGIN_ADMIN_TOKEN: "STORE_SCAN_LOGIN_ADMIN_TOKEN",
  SCAN_LOGIN_SECRET: "STORE_SCAN_LOGIN_SECRET",
  TURNSTILE_SECRET: "STORE_TURNSTILE_SECRET",
  TURNSTILE_SITE_KEY: "STORE_TURNSTILE_SITE_KEY",
} as const;

export type StoreSecretName = keyof typeof STORE_SECRET_BINDINGS;
export type SecretSource = "worker" | "store" | "env";
export const SECRET_SOURCE_KINDS: readonly SecretSource[] = ["worker", "store", "env"];

/** A Secrets Store binding (`SecretsStoreSecret` in workers-types). */
export interface SecretsStoreBinding {
  get(): Promise<string>;
}

export interface SecretSourcesEnv {
  SECRET_SOURCES?: string;
}

/** The bindings, typed for the Workers' Env interfaces. */
export interface StoreSecretsEnv extends SecretSourcesEnv {
  STORE_ADMIN_SECRET?: SecretsStoreBinding;
  STORE_CONSOLE_SESSION_SECRET?: SecretsStoreBinding;
  STORE_SCAN_LOGIN_ADMIN_TOKEN?: SecretsStoreBinding;
  STORE_SCAN_LOGIN_SECRET?: SecretsStoreBinding;
  STORE_TURNSTILE_SECRET?: SecretsStoreBinding;
  STORE_TURNSTILE_SITE_KEY?: SecretsStoreBinding;
}

/** A named configuration error: `status` and `code` are what the Workers' error responses carry. Never a value. */
export type SecretSourceErrorCode = "secret_sources_invalid" | "secret_binding_missing" | "secret_store_unavailable";

export class SecretSourceError extends Error {
  readonly status = 503;
  readonly code: SecretSourceErrorCode;
  constructor(code: SecretSourceErrorCode, message: string) {
    super(message);
    this.name = "SecretSourceError";
    this.code = code;
  }
}

export function isStoreSecretName(name: string): name is StoreSecretName {
  return Object.hasOwn(STORE_SECRET_BINDINGS, name);
}

/** `SECRET_SOURCES` parsed: `NAME=source` entries, comma or whitespace separated. Throws `secret_sources_invalid`. */
export function parseSecretSources(raw: string | undefined): Map<StoreSecretName, SecretSource> {
  const out = new Map<StoreSecretName, SecretSource>();
  for (const entry of (raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const eq = entry.indexOf("=");
    const name = eq > 0 ? entry.slice(0, eq) : entry;
    const source = eq > 0 ? entry.slice(eq + 1) : "";
    if (!isStoreSecretName(name)) {
      throw new SecretSourceError(
        "secret_sources_invalid",
        `SECRET_SOURCES names "${name}", which can't be configured there; it takes ${Object.keys(STORE_SECRET_BINDINGS).join(", ")}`,
      );
    }
    if (!(SECRET_SOURCE_KINDS as readonly string[]).includes(source)) {
      throw new SecretSourceError("secret_sources_invalid", `SECRET_SOURCES: ${name} must be ${name}=worker, ${name}=store or ${name}=env (it is "${entry}")`);
    }
    if (out.has(name)) throw new SecretSourceError("secret_sources_invalid", `SECRET_SOURCES lists ${name} twice`);
    out.set(name, source as SecretSource);
  }
  return out;
}

export function secretSource(env: object, name: StoreSecretName): SecretSource {
  return parseSecretSources((env as SecretSourcesEnv).SECRET_SOURCES).get(name) ?? "worker";
}

function isStoreBinding(value: unknown): value is SecretsStoreBinding {
  return !!value && typeof (value as { get?: unknown }).get === "function";
}

/**
 * Reads one Secrets Store binding. `what` names the setting for errors (`ADMIN_SECRET`, `tool header key "ss1"`).
 * Throws `secret_binding_missing` when the Worker has no such binding, `secret_store_unavailable` when the read fails
 * (the store secret does not exist, lacks the `workers` scope, or the store is down).
 */
export async function readStoreBinding(env: object, binding: string, what: string): Promise<string> {
  const value = (env as Record<string, unknown>)[binding];
  if (!isStoreBinding(value)) {
    throw new SecretSourceError(
      "secret_binding_missing",
      `${what} comes from Secrets Store, but this Worker has no ${binding} binding: add it to secrets_store_secrets in the wrangler config`,
    );
  }
  try {
    return await value.get();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SecretSourceError("secret_store_unavailable", `Reading ${what} from Secrets Store binding ${binding} failed: ${detail}`);
  }
}

/**
 * One secret's value from its configured source: the store binding, or the Worker secret or env var of that name
 * (undefined when unset, as before). For code that runs on the runtime's own env: Durable Objects and Workflows.
 */
export async function readSecret(env: object, name: StoreSecretName): Promise<string | undefined> {
  const values = env as Record<string | symbol, unknown>;
  if (values[RESOLVED] === true && Object.hasOwn(values, name)) return values[name] as string | undefined;
  if (secretSource(env, name) === "store") return readStoreBinding(env, STORE_SECRET_BINDINGS[name], name);
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

const RESOLVED = Symbol.for("camelrun.secret-sources.resolved");

/**
 * The env with every `store` secret read from its binding (in parallel), for one invocation. A secret that can't be
 * read becomes a property that throws its named error when code reads it, so only the requests that need it fail.
 * The env is returned as it is when nothing comes from the store, and an env already resolved is not read again.
 */
export async function withSecretSources<E extends object>(env: E): Promise<E> {
  const values = env as Record<string | symbol, unknown>;
  if (values[RESOLVED] === true) return env;
  const stored = [...parseSecretSources((env as SecretSourcesEnv).SECRET_SOURCES)].filter(([, source]) => source === "store");
  if (stored.length === 0) return env;
  const reads = await Promise.allSettled(stored.map(([name]) => readStoreBinding(env, STORE_SECRET_BINDINGS[name], name)));
  const out = { ...env } as Record<string | symbol, unknown>;
  stored.forEach(([name], i) => {
    const read = reads[i]!;
    Object.defineProperty(out, name, read.status === "fulfilled"
      ? { value: read.value, enumerable: true, configurable: true }
      : { get: () => { throw read.reason; }, enumerable: false, configurable: true });
  });
  Object.defineProperty(out, RESOLVED, { value: true, enumerable: false });
  return out as E;
}
