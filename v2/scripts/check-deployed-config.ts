/**
 * Deploy gate (`.github/workflows/deploy.yml`): fails when a Worker about to deploy lacks a secret or var that
 * `config/settings.json` marks `production.<worker>.required`, has one it still marks `pending` (promote it), or holds
 * a production name as the wrong kind; warns on a missing `pending` one (`worker/src/production-config.ts`).
 * Run from `v2/`:
 *
 *   node --experimental-strip-types scripts/check-deployed-config.ts camelrun-v2-prod camelrun-v2-ingress
 *
 * It reads each Worker's deployed secret and var names (never values) with the deploy's own CLOUDFLARE_API_TOKEN:
 * `GET /accounts/:account/workers/scripts/:name/settings`, which `wrangler secret list` also calls for secrets but
 * which also lists the dashboard vars that `keep_vars` preserves, with their kind (`secret_text` is a secret). The
 * config's `vars` count as present vars, since this deploy applies them.
 */
import { readFileSync } from "node:fs";
import { checkWorkerConfig, PRODUCTION_WORKERS, type DeployedName } from "../worker/src/production-config.ts";
import { parseJsonc } from "./check-worker-config.ts";

const NAMED_TYPES = new Set(["secret_text", "plain_text", "json"]);

async function deployedNames(account: string, token: string, worker: string): Promise<DeployedName[] | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/settings`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null;
  const body = (await res.json().catch(() => null)) as { success?: boolean; result?: { bindings?: Array<{ name: string; type: string }> } } | null;
  if (!res.ok || !body?.success || !Array.isArray(body.result?.bindings)) {
    throw new Error(`Reading ${worker}'s settings failed: HTTP ${res.status}`);
  }
  return body.result.bindings
    .filter((b) => NAMED_TYPES.has(b.type))
    .map((b) => ({ name: b.name, kind: b.type === "secret_text" ? "secret" : "var" }));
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
  const vars = Object.keys((config.vars as Record<string, unknown> | undefined) ?? {});
  const { errors, warnings, notices } = checkWorkerConfig(worker, [...names, ...vars.map((name) => ({ name, kind: "var" as const }))]);
  for (const line of notices) console.log(`::notice::${line}`);
  for (const line of warnings) console.log(`::warning::${line}`);
  for (const line of errors) console.log(`::error::${line}`);
  console.log(`${worker}: ${errors.length} errors, ${warnings.length} missing pending`);
  if (errors.length) failed = true;
}
process.exit(failed ? 1 : 0);
