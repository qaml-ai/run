/**
 * Deploy gate (`.github/workflows/deploy.yml`): fails when a Worker about to deploy lacks a secret or var that
 * `config/settings.json` marks `production.<worker>.required`, warns on a `pending` one (`worker/src/production-config.ts`).
 * Run from `v2/`:
 *
 *   node --experimental-strip-types scripts/check-deployed-config.ts camelrun-v2-prod camelrun-v2-ingress
 *
 * It reads each Worker's deployed secret and var names (never values) with the deploy's own CLOUDFLARE_API_TOKEN:
 * `GET /accounts/:account/workers/scripts/:name/settings`, which `wrangler secret list` also calls for secrets but
 * which also lists the dashboard vars that `keep_vars` preserves. The config's `vars` and `secrets_store_secrets`
 * bindings count as present, since this deploy applies them.
 *
 * Secrets Store (`shared/secret-sources.ts`): every `secrets_store_secrets` binding in the config must name a secret
 * that exists in its store with the `workers` scope, checked here (names and scopes only, never a value) so a missing
 * one stops the deploy before any Worker ships. This needs the token's Account > Secrets Store permission (Edit, which
 * a deploy that binds store secrets needs anyway).
 */
import { readFileSync } from "node:fs";
import { checkWorkerConfig, PRODUCTION_WORKERS } from "../worker/src/production-config.ts";
import { parseSecretSources } from "../shared/secret-sources.ts";
import { parseJsonc } from "./check-worker-config.ts";

const NAMED_TYPES = new Set(["secret_text", "plain_text", "json", "secrets_store_secret"]);

interface StoreBinding { binding: string; store_id: string; secret_name: string }

/** The store's secret names and scopes (metadata only; Secrets Store never returns a value). */
async function storeSecrets(account: string, token: string, store: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let page = 1; ; page++) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${account}/secrets_store/stores/${store}/secrets?per_page=100&page=${page}`;
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => null)) as {
      success?: boolean;
      result?: Array<{ name: string; scopes?: string[] }>;
      result_info?: { total_count?: number };
    } | null;
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Reading Secrets Store ${store} was refused (HTTP ${res.status}): give the deploy token Account > Secrets Store > Edit`);
    }
    if (!res.ok || !body?.success || !Array.isArray(body.result)) throw new Error(`Reading Secrets Store ${store} failed: HTTP ${res.status}`);
    for (const s of body.result) out.set(s.name, s.scopes ?? []);
    if (body.result.length < 100 || out.size >= (body.result_info?.total_count ?? 0)) return out;
  }
}

/** Errors for config bindings whose store secret is missing or not bound-able to Workers. */
async function checkStoreBindings(account: string, token: string, worker: string, bindings: StoreBinding[]): Promise<string[]> {
  const errors: string[] = [];
  const stores = new Map<string, Map<string, string[]>>();
  for (const b of bindings) {
    if (!b.store_id || !b.secret_name) {
      errors.push(`${worker}: secrets_store_secrets binding ${b.binding} needs store_id and secret_name`);
      continue;
    }
    if (!stores.has(b.store_id)) stores.set(b.store_id, await storeSecrets(account, token, b.store_id));
    const scopes = stores.get(b.store_id)!.get(b.secret_name);
    if (!scopes) errors.push(`${worker}: ${b.binding} names Secrets Store secret ${b.secret_name}, which store ${b.store_id} does not have (create it first: wrangler secrets-store secret create ${b.store_id} --name ${b.secret_name} --scopes workers --remote)`);
    else if (!scopes.includes("workers")) errors.push(`${worker}: Secrets Store secret ${b.secret_name} (${b.binding}) lacks the workers scope (it has ${scopes.join(", ") || "none"})`);
  }
  return errors;
}

async function deployedNames(account: string, token: string, worker: string): Promise<string[] | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/settings`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null;
  const body = (await res.json().catch(() => null)) as { success?: boolean; result?: { bindings?: Array<{ name: string; type: string }> } } | null;
  if (!res.ok || !body?.success || !Array.isArray(body.result?.bindings)) {
    throw new Error(`Reading ${worker}'s settings failed: HTTP ${res.status}`);
  }
  return body.result.bindings.filter((b) => NAMED_TYPES.has(b.type)).map((b) => b.name);
}

const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
if (!account || !token) {
  console.log("::error::CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  process.exit(1);
}
let failed = false;
for (const worker of process.argv.slice(2)) {
  const target = PRODUCTION_WORKERS[worker];
  if (!target) {
    console.log(`::error::${worker} is not a production Worker (worker/src/production-config.ts)`);
    failed = true;
    continue;
  }
  const names = await deployedNames(account, token, worker);
  if (!names) {
    console.log(`::warning::${worker} is not deployed yet; its config was not checked`);
    continue;
  }
  const config = parseJsonc(readFileSync(target.config, "utf8"));
  const varValues = (config.vars as Record<string, unknown> | undefined) ?? {};
  const vars = Object.keys(varValues);
  const storeBindings = (config.secrets_store_secrets as StoreBinding[] | undefined) ?? [];
  let sources;
  try {
    sources = parseSecretSources(typeof varValues.SECRET_SOURCES === "string" ? varValues.SECRET_SOURCES : undefined);
  } catch (error) {
    console.log(`::error::${worker}: ${(error as Error).message}`);
    failed = true;
    continue;
  }
  const { errors, warnings, notices } = checkWorkerConfig(worker, [...names, ...vars, ...storeBindings.map((b) => b.binding)], sources);
  errors.push(...await checkStoreBindings(account, token, worker, storeBindings));
  for (const line of notices) console.log(`::notice::${line}`);
  for (const line of warnings) console.log(`::warning::${line}`);
  for (const line of errors) console.log(`::error::${line}`);
  console.log(`${worker}: ${errors.length} missing required, ${warnings.length} missing optional`);
  if (errors.length) failed = true;
}
process.exit(failed ? 1 : 0);
