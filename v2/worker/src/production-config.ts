/**
 * camelRun's own production deployment, read from `v2/config/settings.json` (the one list of every setting the
 * Workers read, kept in step with the code by `tests/config-docs.test.ts`). An entry's `production.<worker>` says what
 * production needs: `required` (a deploy without it fails), `pending` (missing now, a warning with why) and `source`
 * (where the value lives, when it is not a Cloudflare-only secret or a config var). Names only: never a value.
 *
 * `scripts/check-deployed-config.ts` runs `checkWorkerConfig` in the deploy before any Worker ships;
 * `GET /v2/health/deep` reports `missingWorkerConfig` for the production Worker.
 */
import settingsFile from "../../config/settings.json" with { type: "json" };
import { isStoreSecretName, parseSecretSources, STORE_SECRET_BINDINGS, type SecretSource, type StoreSecretName } from "../../shared/secret-sources.ts";

export interface ProductionNeed {
  required?: boolean;
  pending?: string;
  source?: string;
}

interface Setting {
  name: string;
  kind: "secret" | "var" | "binding" | "deploy";
  workers: string[];
  required: string;
  note: string;
  production?: Record<string, ProductionNeed>;
}

const SETTINGS = (settingsFile as { settings: Setting[] }).settings;

/** The deployed Workers: their settings.json worker name and their Wrangler config (relative to `v2/`). */
export const PRODUCTION_WORKERS: Record<string, { worker: string; config: string }> = {
  "camelrun-v2-prod": { worker: "api", config: "worker/wrangler.production.jsonc" },
  "camelrun-v2-ingress": { worker: "ingress", config: "ingress/wrangler.jsonc" },
  "camelrun-v2-codemode-sandbox": { worker: "codemode-sandbox", config: "codemode-sandbox/wrangler.jsonc" },
  "camelrun-v2-svg-renderer": { worker: "svg-renderer", config: "svg-renderer/wrangler.jsonc" },
};

const DEFAULT_SOURCE = { secret: "a Cloudflare Worker secret", var: "the Wrangler config vars" } as const;

/** The secrets and vars (not bindings or deploy settings) settings.json lists for a Worker. */
export function workerSettings(worker: string): Setting[] {
  return SETTINGS.filter((s) => (s.kind === "secret" || s.kind === "var") && s.workers.includes(worker));
}

export interface ConfigCheckResult {
  errors: string[];
  warnings: string[];
  notices: string[];
}

/**
 * Compares a deployed Worker's secret, var and Secrets Store binding names (plus the config's own vars and bindings,
 * which the deploy applies) with settings.json. `sources` is the config's SECRET_SOURCES: a secret read from Secrets
 * Store is present when its STORE_ binding is, and a Worker secret left behind under its name is reported for
 * removal. Pure, so the test can drive it.
 */
export function checkWorkerConfig(
  deployed: string,
  present: Iterable<string>,
  sources: Map<StoreSecretName, SecretSource> = new Map(),
): ConfigCheckResult {
  const target = PRODUCTION_WORKERS[deployed];
  if (!target) return { errors: [`${deployed} is not a production Worker (worker/src/production-config.ts)`], warnings: [], notices: [] };
  const have = new Set(present);
  const listed = workerSettings(target.worker);
  const result: ConfigCheckResult = { errors: [], warnings: [], notices: [] };
  const fromStore = (name: string) => isStoreSecretName(name) && sources.get(name) === "store";
  for (const s of listed) {
    if (s.required === "test-only") {
      if (have.has(s.name)) result.notices.push(`${deployed}: ${s.name} is a test-only setting and is set in production`);
      continue;
    }
    if (fromStore(s.name)) {
      const binding = STORE_SECRET_BINDINGS[s.name as StoreSecretName];
      if (have.has(s.name)) {
        result.notices.push(`${deployed}: ${s.name} comes from Secrets Store (${binding}); the Worker secret ${s.name} is unused: remove it (wrangler secret delete ${s.name} --name ${deployed})`);
      }
      if (!have.has(binding)) {
        result.errors.push(`${deployed}: SECRET_SOURCES reads ${s.name} from Secrets Store, but the Worker has no ${binding} binding (secrets_store_secrets)`);
      }
      continue;
    }
    if (have.has(s.name)) continue;
    const need = s.production?.[target.worker];
    if (!need?.required && !need?.pending) continue;
    const kind = s.kind as "secret" | "var";
    const line = `${deployed}: ${kind} ${s.name} is missing (${s.note}; value in ${need.source ?? DEFAULT_SOURCE[kind]})`;
    if (need.required) result.errors.push(line);
    else result.warnings.push(`${line}: ${need.pending}`);
  }
  const known = new Set([...listed.map((s) => s.name), ...bindingSettings(target.worker)]);
  for (const name of have) {
    if (!known.has(name)) result.notices.push(`${deployed}: ${name} is set but no code reads it; remove it`);
  }
  return result;
}

/** The Secrets Store bindings settings.json lists for a Worker. */
function bindingSettings(worker: string): string[] {
  return SETTINGS.filter((s) => s.kind === "binding" && (s as { binding?: string }).binding === "secrets_store_secret" && s.workers.includes(worker)).map((s) => s.name);
}

/** The production Worker's missing required and pending names, for `GET /v2/health/deep`. */
export function missingWorkerConfig(env: object): { required: string[]; optional: string[] } {
  const required: string[] = [];
  const optional: string[] = [];
  const values = env as Record<string, unknown>;
  const sources = parseSecretSources(typeof values.SECRET_SOURCES === "string" ? values.SECRET_SOURCES : undefined);
  for (const s of workerSettings("api")) {
    const need = s.production?.api;
    if (!need?.required && !need?.pending) continue;
    // A Secrets Store secret is present when its binding is (its value is read, and checked, where it is used).
    const name = isStoreSecretName(s.name) && sources.get(s.name) === "store" ? STORE_SECRET_BINDINGS[s.name] : s.name;
    const value = values[name];
    if (typeof value === "string" ? value.trim() : value) continue;
    (need.required ? required : optional).push(s.name);
  }
  return { required, optional };
}
