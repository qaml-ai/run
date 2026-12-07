/**
 * SPIKE (do not merge): generate a Varlock `.env.schema` (@env-spec) for one Worker from `config/settings.json`.
 *
 *   node --experimental-strip-types scripts/gen-env-schema.ts ingress > ingress/.env.schema
 *   node --experimental-strip-types scripts/gen-env-schema.ts ingress --check   # fails when the file is stale
 *
 * settings.json stays the source of truth: it also describes bindings, several Workers per name and per-Worker
 * production status, none of which @env-spec can express. The schema is a derived view for Varlock's loader,
 * type generation and leak protection. Only `var` and `secret` kinds are emitted (bindings live in wrangler config).
 *
 * Mapping:
 *   kind secret                    -> @sensitive
 *   kind var                       -> @public
 *   required: required             -> @required
 *   production.<worker>.required   -> @required=forEnv(production)
 *   production.<worker>.pending    -> @optional, with the reason as a comment
 *   anything else                  -> @optional
 *   default                        -> the item's value
 *   doc                            -> @docs(<GitHub URL>)
 *   TYPES below                    -> @type (settings.json has no type field yet)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface Setting {
  name: string;
  kind: "secret" | "var" | "binding" | "deploy";
  workers: string[];
  required: string;
  feature?: string;
  default: string | null;
  doc?: string;
  note?: string;
  status?: string;
  production?: Record<string, { required?: boolean; pending?: string; source?: string }>;
}

const DOCS_BASE = "https://github.com/qaml-ai/run/blob/main/";

// settings.json has no type column; a migration would add one there instead of keeping this table.
const TYPES: Record<string, string> = {
  SIGNUP_MODE: "enum(open, oauth_only, invite)",
  AGENT_ADMIN_ACCESS_TEAM: "url",
  GITHUB_WEB_URL: "url",
  GITHUB_API_URL: "url",
  GOOGLE_ISSUER: "url",
};

const here = dirname(fileURLToPath(import.meta.url));
const worker = process.argv[2];
const check = process.argv.includes("--check");
if (!worker) {
  console.error("usage: gen-env-schema.ts <worker> [--check]");
  process.exit(2);
}
const { settings } = JSON.parse(readFileSync(join(here, "../config/settings.json"), "utf8")) as { settings: Setting[] };
const items = settings.filter((s) => s.workers.includes(worker) && (s.kind === "var" || s.kind === "secret"));

const out: string[] = [
  `# GENERATED from v2/config/settings.json by v2/scripts/gen-env-schema.ts ${worker}. Do not edit by hand.`,
  "# SPIKE: Varlock evaluation, see the draft PR \"spike: varlock for ingress config (do not merge)\".",
  "#",
  "# @defaultSensitive=false @defaultRequired=false",
  "# @currentEnv=$CAMELRUN_ENV",
  "# @generateTsTypes(path=./varlock-env.d.ts, auto=false)",
  "# @plugin(@varlock/aws-secrets-plugin)",
  "# @initAws(region=us-west-2)",
  "# ---",
  "",
  "# Which deployment this is; selects .env.<CAMELRUN_ENV>. Never reaches the Worker.",
  "# @type=enum(development, pilot, production) @internal",
  "CAMELRUN_ENV=development",
];
for (const s of items) {
  const prod = s.production?.[worker];
  const decorators: string[] = [s.kind === "secret" ? "@sensitive" : "@public"];
  if (s.required === "required") decorators.push("@required");
  else if (prod?.required) decorators.push("@required=forEnv(production)");
  else decorators.push("@optional");
  if (TYPES[s.name]) decorators.push(`@type=${TYPES[s.name]}`);
  out.push("");
  const desc = [`${s.required}${s.feature ? `, feature ${s.feature}` : ""}`];
  if (s.note) desc.push(s.note);
  if (prod?.pending) desc.push(`production pending: ${prod.pending}`);
  if (prod?.source) desc.push(`production source: ${prod.source}`);
  for (const line of desc) out.push(`# ${line}`);
  out.push(`# ${decorators.join(" ")}`);
  if (s.doc) out.push(`# @docs(${DOCS_BASE}${s.doc})`);
  out.push(`${s.name}=${s.default ?? ""}`);
}
const text = `${out.join("\n")}\n`;
const target = join(here, `../${worker}/.env.schema`);
if (check) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current !== text) {
    console.error(`${target} is stale: run scripts/gen-env-schema.ts ${worker}`);
    process.exit(1);
  }
} else {
  writeFileSync(target, text);
  console.log(`wrote ${target} (${items.length} items)`);
}
