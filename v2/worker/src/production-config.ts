/**
 * camelRun's own production deployment, read from `v2/config/settings.json` (the one list of every setting the
 * Workers read, kept in step with the code by `tests/config-docs.test.ts`). An entry's `production.<worker>` says what
 * production needs (`checkManifest` enforces the shape; `npm run check:config` runs it):
 *
 * - `required: true`: production has it, and a deploy without it fails.
 * - `pending: "<why>"`, with `owner` and `since` (YYYY-MM-DD): not set yet. A warning in the deploy; deep health warns
 *   once it is older than `PENDING_OVERDUE_DAYS`. A pending name that production has is an error: promote it.
 * - `source`: where the value lives (`SOURCE_SCHEMES`). Every secret that is required or pending declares one.
 * - `deployedAs: "secret"`: a var production holds as a Worker secret. The deploy gate accepts that kind; `note`
 *   says why it stays.
 *
 * `scripts/check-deployed-config.ts` runs `checkWorkerConfig` in the deploy before any Worker ships;
 * `GET /v2/health/deep` reports `missingWorkerConfig` and `pendingWorkerConfig`. Names only: never a value.
 */
import settingsFile from "../../config/settings.json" with { type: "json" };

export interface ProductionNeed {
  required?: boolean;
  pending?: string;
  /** Who makes a pending name required (a GitHub login). */
  owner?: string;
  /** The day a pending name became pending (YYYY-MM-DD). */
  since?: string;
  source?: string;
  deployedAs?: "secret";
  note?: string;
}

export interface Setting {
  name: string;
  kind: "secret" | "var" | "binding" | "deploy";
  workers: string[];
  required: string;
  note: string;
  production?: Record<string, ProductionNeed>;
}

/** A pending name older than this many days is a `warn` in deep health and the ops Health tab. */
export const PENDING_OVERDUE_DAYS = 3;

/**
 * Where a production value lives, as `<scheme>` or `<scheme>:<reference>`:
 * - `aws:<secret id>[#<json key>]`: AWS Secrets Manager (us-west-2).
 * - `1password:<vault>/<item>`.
 * - `github-actions:<NAME>`: a GitHub Actions secret the deploy applies.
 * - `cloudflare-only`: only the Worker has it; recreate it from its issuer if lost (`note` says where).
 * - `dashboard`: a var set in the Cloudflare dashboard, kept by `keep_vars`.
 * - `config`: the Wrangler config's `vars`.
 * - `same-as:<worker>`: the same value as that Worker's entry, whose source applies.
 * - `unset`: production leaves it unset on purpose (the code default applies).
 * - `unknown`: nobody has recorded it yet. Allowed so the gap is visible; replace it.
 */
export const SOURCE_SCHEMES = {
  aws: "ref",
  "1password": "ref",
  "github-actions": "ref",
  "cloudflare-only": "none",
  dashboard: "none",
  config: "none",
  "same-as": "ref",
  unset: "none",
  unknown: "none",
} as const;

const SETTINGS = (settingsFile as { settings: Setting[] }).settings;

/** The deployed Workers: their settings.json worker name and their Wrangler config (relative to `v2/`). */
export const PRODUCTION_WORKERS: Record<string, { worker: string; config: string; code?: string }> = {
  "camelrun-v2-prod": { worker: "api", config: "worker/wrangler.production.jsonc" },
  // camelFS's Durable Objects in their own script (docs/operations/do-script-split-runbook.md). It runs the API
  // Worker's code (`code`), so any api setting is a known name there.
  "camelrun-v2-prod-camelfs": { worker: "camelfs", config: "worker/wrangler.production-camelfs.jsonc", code: "api" },
  // TenantDO and SignupGuardDO in their own script (docs/operations/tenant-do-split-runbook.md). Runs API Worker code.
  "camelrun-v2-prod-tenant": { worker: "tenant", config: "worker/wrangler.production-tenant.jsonc", code: "api" },
  "camelrun-v2-ingress": { worker: "ingress", config: "ingress/wrangler.jsonc" },
  "camelrun-v2-codemode-sandbox": { worker: "codemode-sandbox", config: "codemode-sandbox/wrangler.jsonc" },
  "camelrun-v2-svg-renderer": { worker: "svg-renderer", config: "svg-renderer/wrangler.jsonc" },
  // /ops/mcp and /ops/scan-login/mcp, behind the ingress's OPS_MCP binding. No secrets or vars of its own.
  "camelrun-v2-ops-mcp": { worker: "ops-mcp", config: "ops-mcp/wrangler.jsonc" },
};

const DEFAULT_SOURCE = { secret: "unknown", var: "config" } as const;
const WORKER_BY_NAME = Object.fromEntries(Object.entries(PRODUCTION_WORKERS).map(([deployed, t]) => [t.worker, deployed]));

/** The secrets and vars (not bindings or deploy settings) settings.json lists for a Worker. */
export function workerSettings(worker: string): Setting[] {
  return SETTINGS.filter((s) => (s.kind === "secret" || s.kind === "var") && s.workers.includes(worker));
}

export interface ConfigCheckResult {
  errors: string[];
  warnings: string[];
  notices: string[];
}

/** A deployed secret or var: its name and, when known, how Cloudflare holds it. */
export type DeployedName = string | { name: string; kind: "secret" | "var" };

/** How production must hold a name: the manifest kind, or `deployedAs`. */
function expectedKind(s: Setting, need: ProductionNeed | undefined): "secret" | "var" {
  return need?.deployedAs ?? (s.kind as "secret" | "var");
}

/** Where the value lives, for a message. */
function sourceOf(s: Setting, need: ProductionNeed | undefined): string {
  return need?.source ?? DEFAULT_SOURCE[expectedKind(s, need)];
}

/**
 * Compares a deployed Worker's secret and var names (plus the config's own vars, which the deploy applies) with
 * settings.json. Pure, so the test can drive it. Errors fail the deploy: a required name that is missing, a pending
 * name that is set (promote it to `required: true`), and a production name held as the wrong kind (a var as a
 * secret, or a secret as a plain var) that the manifest does not record with `deployedAs`.
 */
export function checkWorkerConfig(deployed: string, present: Iterable<DeployedName>): ConfigCheckResult {
  const target = PRODUCTION_WORKERS[deployed];
  if (!target) return { errors: [`${deployed} is not a production Worker (worker/src/production-config.ts)`], warnings: [], notices: [] };
  const have = new Map<string, "secret" | "var" | undefined>();
  for (const entry of present) {
    if (typeof entry === "string") {
      if (!have.has(entry)) have.set(entry, undefined);
    } else have.set(entry.name, entry.kind);
  }
  const listed = workerSettings(target.worker);
  const result: ConfigCheckResult = { errors: [], warnings: [], notices: [] };
  if (have.has("EMAIL_OUTBOX")) result.errors.push(`${deployed}: EMAIL_OUTBOX is forbidden in production`);
  const where = `config/settings.json production.${target.worker}`;
  for (const s of listed) {
    if (s.required === "test-only") {
      if (s.name !== "EMAIL_OUTBOX" && have.has(s.name)) result.notices.push(`${deployed}: ${s.name} is a test-only setting and is set in production`);
      continue;
    }
    const need = s.production?.[target.worker];
    if (have.has(s.name)) {
      if (need?.pending) {
        result.errors.push(`${deployed}: ${s.kind} ${s.name} is set in production but ${where} marks it pending ("${need.pending}"): promote it to "required": true and drop pending, owner and since`);
      }
      const kind = have.get(s.name);
      const expected = expectedKind(s, need);
      if (kind && kind !== expected) {
        const line = `${deployed}: ${s.name} is deployed as a ${kind}, but ${where} expects a ${expected}`;
        if (!need) result.notices.push(line);
        else if (kind === "secret") result.errors.push(`${line}: record "deployedAs": "secret" with a note, or redeploy it as a var`);
        else result.errors.push(`${line}: a secret must not be a plain var (its value shows in the dashboard); wrangler secret put it`);
      }
      continue;
    }
    if (!need?.required && !need?.pending) continue;
    const kind = expectedKind(s, need);
    const line = `${deployed}: ${kind} ${s.name} is missing (${s.note}; source ${sourceOf(s, need)})`;
    if (need.required) result.errors.push(line);
    else result.warnings.push(`${line}: ${need.pending} (owner ${need.owner}, pending since ${need.since})`);
  }
  const known = new Set([...listed, ...(target.code ? workerSettings(target.code) : [])].map((s) => s.name));
  for (const name of have.keys()) {
    if (!known.has(name)) result.notices.push(`${deployed}: ${name} is set but no code reads it; remove it`);
  }
  return result;
}

/**
 * The production Worker's missing required and pending names, for `GET /v2/health/deep`. A deployment that is not
 * camelAI production (`DEPLOYMENT_KIND=self_host`, set by `npm run byo:deploy`) counts only the names every deployment
 * needs (settings.json `required: "required"` that production also requires), and nothing pending.
 */
export function missingWorkerConfig(env: object): { required: string[]; optional: string[] } {
  const required: string[] = [];
  const optional: string[] = [];
  const values = env as Record<string, unknown>;
  const selfHost = isSelfHost(values);
  for (const s of workerSettings("api")) {
    const need = s.production?.api;
    if (!need?.required && !need?.pending) continue;
    if (selfHost && !(need.required && s.required === "required")) continue;
    if (isSet(values[s.name])) continue;
    (need.required ? required : optional).push(s.name);
  }
  return { required, optional };
}

function isSelfHost(values: Record<string, unknown>): boolean {
  return typeof values.DEPLOYMENT_KIND === "string" && values.DEPLOYMENT_KIND.trim() === "self_host";
}

function isSet(value: unknown): boolean {
  return Boolean(typeof value === "string" ? value.trim() : value);
}

export interface PendingConfigItem {
  /** The deployed Worker (`camelrun-v2-prod`, ...). */
  worker: string;
  name: string;
  why: string;
  owner: string;
  since: string;
  ageDays: number;
  /** Older than `PENDING_OVERDUE_DAYS`: a `warn` in the ops Health tab. */
  overdue: boolean;
  /** On the production Worker only (the one whose env deep health reads): set already, so promote it. */
  set?: boolean;
}

/**
 * Every pending name of every production Worker, oldest first, for `GET /v2/health/deep`. `env` is the production
 * (api) Worker's, so only its names say whether they are set.
 */
export function pendingWorkerConfig(env: object, now = Date.now()): PendingConfigItem[] {
  const values = env as Record<string, unknown>;
  // camelAI production's pending names mean nothing on a self-host (`DEPLOYMENT_KIND=self_host`).
  if (isSelfHost(values)) return [];
  const items: PendingConfigItem[] = [];
  for (const s of SETTINGS) {
    for (const [worker, need] of Object.entries(s.production ?? {})) {
      if (!need.pending) continue;
      const since = need.since ?? "";
      const at = Date.parse(`${since}T00:00:00Z`);
      const ageDays = Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 86_400_000)) : 0;
      items.push({
        worker: WORKER_BY_NAME[worker] ?? worker,
        name: s.name,
        why: need.pending,
        owner: need.owner ?? "nobody",
        since,
        ageDays,
        // A pending name without a date is never fine: checkManifest rejects it, and here it counts as overdue.
        overdue: !Number.isFinite(at) || ageDays > PENDING_OVERDUE_DAYS,
        ...(worker === "api" ? { set: isSet(values[s.name]) } : {}),
      });
    }
  }
  return items.sort((a, b) => b.ageDays - a.ageDays || a.name.localeCompare(b.name));
}

/** The names `secrets.required` in a production Worker's Wrangler config lists: its required names held as secrets. */
export function requiredSecretNames(worker: string): string[] {
  return workerSettings(worker)
    .filter((s) => s.production?.[worker]?.required && expectedKind(s, s.production[worker]) === "secret")
    .map((s) => s.name)
    .sort();
}

function sourceProblem(source: string): string | null {
  const colon = source.indexOf(":");
  const scheme = colon < 0 ? source : source.slice(0, colon);
  const ref = colon < 0 ? "" : source.slice(colon + 1);
  const kind = SOURCE_SCHEMES[scheme as keyof typeof SOURCE_SCHEMES];
  if (!kind) return `source "${source}" has no known scheme (${Object.keys(SOURCE_SCHEMES).join(", ")})`;
  if (kind === "ref" && !ref.trim()) return `source "${source}" needs a reference after "${scheme}:"`;
  if (kind === "none" && colon >= 0) return `source "${source}": "${scheme}" takes no reference (put details in note)`;
  if (scheme === "same-as" && !WORKER_BY_NAME[ref]) return `source "${source}" names no production Worker`;
  return null;
}

/**
 * The manifest's production needs are well formed (run by `npm run check:config` and the tests). `settings` defaults
 * to config/settings.json; `today` (YYYY-MM-DD) bounds `since`.
 */
export function checkManifest(settings: Setting[] = SETTINGS, today = new Date().toISOString().slice(0, 10)): { errors: string[]; unknownSources: string[] } {
  const errors: string[] = [];
  const unknownSources: string[] = [];
  const workers = new Set(Object.values(PRODUCTION_WORKERS).map((w) => w.worker));
  for (const s of settings) {
    for (const [worker, need] of Object.entries(s.production ?? {})) {
      const at = `${s.name}: production.${worker}`;
      if (!workers.has(worker)) errors.push(`${at}: ${worker} is not a production Worker`);
      if (!s.workers.includes(worker)) errors.push(`${at}, but its workers are ${s.workers.join(", ")}`);
      if (s.kind !== "secret" && s.kind !== "var") errors.push(`${at}: only secrets and vars have production needs`);
      if (s.required === "test-only") errors.push(`${at}: a test-only setting is never needed in production`);
      if (need.required !== true && need.required !== undefined) errors.push(`${at}: required is true or absent`);
      if (!need.required && !need.pending && !need.source && !need.deployedAs) errors.push(`${at} says nothing`);
      if (need.required && need.pending) errors.push(`${at}: required or pending, not both`);
      if (need.pending) {
        if (typeof need.owner !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(need.owner)) errors.push(`${at}: a pending name needs an owner (a GitHub login)`);
        if (typeof need.since !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(need.since) || !Number.isFinite(Date.parse(`${need.since}T00:00:00Z`))) {
          errors.push(`${at}: a pending name needs since, the day it became pending (YYYY-MM-DD)`);
        } else if (need.since > today) errors.push(`${at}: since ${need.since} is in the future`);
      } else if (need.owner !== undefined || need.since !== undefined) errors.push(`${at}: owner and since belong to a pending name only`);
      if (need.deployedAs !== undefined) {
        if (need.deployedAs !== "secret" || s.kind !== "var") errors.push(`${at}: deployedAs is only "secret", for a var production holds as a secret`);
        if (!need.note) errors.push(`${at}: deployedAs needs a note saying why`);
      }
      const secret = expectedKind(s, need) === "secret";
      if (secret && (need.required || need.pending) && !need.source) {
        errors.push(`${at}: a production secret needs a source (${Object.keys(SOURCE_SCHEMES).join(", ")}; "unknown" if nobody knows yet)`);
      }
      if (need.source !== undefined) {
        const problem = typeof need.source === "string" ? sourceProblem(need.source) : "source is a string";
        if (problem) errors.push(`${at}: ${problem}`);
        else if (need.source === "unknown") unknownSources.push(`${WORKER_BY_NAME[worker] ?? worker} ${s.name}`);
      }
    }
  }
  return { errors, unknownSources };
}
